// Package personsvc is the narrow client delivery-api uses to register an app in
// the person-service (D1) people directory through POST /apps.
//
// It is a leaf package (stdlib only) so both the app-identity approval flow and
// the composition root can depend on it. A 409 "already exists" answer counts as
// success, which makes re-approval harmless; every other non-2xx status, timeout
// or transport failure is an error the caller must stop on.
package personsvc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// defaultTimeout matches provisioning-api's personsvc client.
	defaultTimeout = 5 * time.Second

	appsPath = "/apps"

	accessClientIDHeader     = "CF-Access-Client-Id"
	accessClientSecretHeader = "CF-Access-Client-Secret"

	// maxResponseBytes caps how much of a response is drained.
	maxResponseBytes = 64 << 10

	// maxListResponseBytes caps the GET /apps body. It is larger than maxResponseBytes because a
	// truncated list is unparseable; an over-limit body is an error, never truncated.
	maxListResponseBytes = 1 << 20
)

// ErrNotConfigured means no person-service origin is configured.
var ErrNotConfigured = errors.New("person-service origin is not configured")

// Config configures a Client.
type Config struct {
	// BaseURL is the person-service origin. A trailing slash is tolerated. Empty
	// means the client is not usable.
	BaseURL string
	// AccessClientID and AccessClientSecret are the Cloudflare Access service
	// token headers, each sent only when non-empty. The secret is never logged.
	AccessClientID     string
	AccessClientSecret string
	// HTTPClient is optional; when nil a client with Timeout and no redirect
	// following is built. A supplied client is used as is: the caller owns its
	// redirect policy and timeout (a followed redirect would re-POST the body).
	HTTPClient *http.Client
	// Timeout bounds each request. Optional; defaults to 5 seconds.
	Timeout time.Duration
	// Logger receives one start and one end line per CreateApp. Nil uses slog.Default.
	Logger *slog.Logger
}

// Client registers apps in person-service.
type Client struct {
	baseURL      string
	accessID     string
	accessSecret string
	httpClient   *http.Client
	logger       *slog.Logger
}

// NewClient builds a Client from config.
func NewClient(config Config) *Client {
	timeout := config.Timeout
	if timeout == 0 {
		timeout = defaultTimeout
	}
	httpClient := config.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{
			Timeout: timeout,
			// A redirect is never followed: it would re-POST the body elsewhere.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Client{
		baseURL:      strings.TrimSuffix(config.BaseURL, "/"),
		accessID:     config.AccessClientID,
		accessSecret: config.AccessClientSecret,
		httpClient:   httpClient,
		logger:       logger,
	}
}

// Configured reports whether a person-service origin is configured.
func (client *Client) Configured() bool {
	return client.baseURL != ""
}

type createAppRequest struct {
	AppID       string `json:"app_id"`
	DisplayName string `json:"display_name"`
}

// CreateApp registers appID in person-service. 2xx and 409 (already exists)
// return nil. Any other status returns an error naming only the status code,
// never the response body.
func (client *Client) CreateApp(ctx context.Context, appID string, displayName string) error {
	if !client.Configured() {
		return ErrNotConfigured
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc create app start", "app_id", appID)

	status, outcome, callErr := client.post(ctx, appID, displayName)

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc create app end", append(attrs, "error", callErr.Error())...)
		return callErr
	}
	client.logger.InfoContext(ctx, "personsvc create app end", attrs...)
	return nil
}

// ErrNameRequired means UpdateAppDisplayName was given a blank name; no request is sent.
var ErrNameRequired = errors.New("person-service: display name is blank")

// ErrAppIDRequired means LookupApp, DeleteApp or CreateAppWithDescription was given a blank app id;
// no request is sent (an empty id would turn DELETE /apps/{id} into a call on the collection path).
var ErrAppIDRequired = errors.New("person-service: app id is blank")

// ErrAppNotFound means person-service has no directory row for the app (404).
var ErrAppNotFound = errors.New("person-service app not found")

type updateAppRequest struct {
	DisplayName string `json:"display_name"`
}

// UpdateAppDisplayName sets the display name of an existing app through
// PATCH /apps/{app_id}. 2xx returns nil, 404 returns ErrAppNotFound, a blank name
// returns ErrNameRequired without a request, and any other status or transport
// failure returns an error naming only the status code. The display name is never
// logged and never appears in an error.
func (client *Client) UpdateAppDisplayName(ctx context.Context, appID string, displayName string) error {
	if !client.Configured() {
		return ErrNotConfigured
	}
	if strings.TrimSpace(displayName) == "" {
		return ErrNameRequired
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc update app display name start", "app_id", appID)

	status, outcome, callErr := client.patch(ctx, appID, displayName)

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc update app display name end",
			append(attrs, "error", callErr.Error())...)
		return callErr
	}
	client.logger.InfoContext(ctx, "personsvc update app display name end", attrs...)
	return nil
}

// patch performs the PATCH and returns the received status (0 when none), an
// outcome label and an error.
func (client *Client) patch(ctx context.Context, appID string, displayName string) (int, string, error) {
	body, marshalErr := json.Marshal(updateAppRequest{DisplayName: displayName})
	if marshalErr != nil {
		return 0, "failed", fmt.Errorf("person-service update app: encode request: %w", marshalErr)
	}
	request, requestErr := http.NewRequestWithContext(
		ctx, http.MethodPatch, client.baseURL+appsPath+"/"+url.PathEscape(appID), bytes.NewReader(body))
	if requestErr != nil {
		return 0, "failed", fmt.Errorf("person-service update app: build request: %w", requestErr)
	}
	request.Header.Set("Content-Type", "application/json")
	if client.accessID != "" {
		request.Header.Set(accessClientIDHeader, client.accessID)
	}
	if client.accessSecret != "" {
		request.Header.Set(accessClientSecretHeader, client.accessSecret)
	}

	response, doErr := client.httpClient.Do(request)
	if doErr != nil {
		return 0, "failed", fmt.Errorf("person-service update app: request failed: %w", doErr)
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResponseBytes))

	switch {
	case response.StatusCode == http.StatusNotFound:
		return response.StatusCode, "not_found", ErrAppNotFound
	case response.StatusCode >= http.StatusOK && response.StatusCode < http.StatusMultipleChoices:
		return response.StatusCode, "updated", nil
	default:
		return response.StatusCode, "failed",
			fmt.Errorf("person-service update app: unexpected status %d", response.StatusCode)
	}
}

type listAppsResponse struct {
	Apps []listedApp `json:"apps"`
}

type listedApp struct {
	AppID       string  `json:"app_id"`
	DisplayName string  `json:"display_name"`
	Description *string `json:"description"`
}

// LookupApp reads appID's display name and description from GET /apps (no pagination), matching
// app_id client-side. A 2xx response without the app is found=false with a nil error. A transport
// error, timeout, non-2xx status, unparseable body or a body over maxListResponseBytes is an error
// (never found=false), so a caller cannot mistake an outage for "absent". The display name and
// description are never logged.
func (client *Client) LookupApp(ctx context.Context, appID string) (string, *string, bool, error) {
	if !client.Configured() {
		return "", nil, false, ErrNotConfigured
	}
	if strings.TrimSpace(appID) == "" {
		return "", nil, false, ErrAppIDRequired
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc lookup app start", "app_id", appID)

	app, found, status, outcome, callErr := client.listFind(ctx, appID)

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc lookup app end", append(attrs, "error", callErr.Error())...)
		return "", nil, false, callErr
	}
	client.logger.InfoContext(ctx, "personsvc lookup app end", attrs...)
	return app.DisplayName, app.Description, found, nil
}

// DeleteApp removes appID's directory row through DELETE /apps/{app_id}. Any 2xx returns nil (the
// endpoint is idempotent, so an already-gone row is success); any other status or transport failure
// returns an error naming only the status code.
func (client *Client) DeleteApp(ctx context.Context, appID string) error {
	if !client.Configured() {
		return ErrNotConfigured
	}
	if strings.TrimSpace(appID) == "" {
		return ErrAppIDRequired
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc delete app start", "app_id", appID)

	status, outcome, callErr := client.delete(ctx, appID)

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc delete app end", append(attrs, "error", callErr.Error())...)
		return callErr
	}
	client.logger.InfoContext(ctx, "personsvc delete app end", attrs...)
	return nil
}

// delete performs the DELETE and returns the received status (0 when none), an outcome label and an
// error.
func (client *Client) delete(ctx context.Context, appID string) (int, string, error) {
	request, requestErr := http.NewRequestWithContext(
		ctx, http.MethodDelete, client.baseURL+appsPath+"/"+url.PathEscape(appID), nil)
	if requestErr != nil {
		return 0, "failed", fmt.Errorf("person-service delete app: build request: %w", requestErr)
	}
	client.setAccessHeaders(request)

	response, doErr := client.httpClient.Do(request)
	if doErr != nil {
		return 0, "failed", fmt.Errorf("person-service delete app: request failed: %w", doErr)
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResponseBytes))

	if response.StatusCode >= http.StatusOK && response.StatusCode < http.StatusMultipleChoices {
		return response.StatusCode, "deleted", nil
	}
	return response.StatusCode, "failed",
		fmt.Errorf("person-service delete app: unexpected status %d", response.StatusCode)
}

func (client *Client) setAccessHeaders(request *http.Request) {
	if client.accessID != "" {
		request.Header.Set(accessClientIDHeader, client.accessID)
	}
	if client.accessSecret != "" {
		request.Header.Set(accessClientSecretHeader, client.accessSecret)
	}
}

// AppExists reports whether person-service lists appID, through GET /apps (no pagination), matching
// app_id client-side. A 2xx response without the app is (false, nil). A transport error, timeout,
// non-2xx status, unparseable body or a body over maxListResponseBytes is an error (never truncated).
func (client *Client) AppExists(ctx context.Context, appID string) (bool, error) {
	if !client.Configured() {
		return false, ErrNotConfigured
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc list apps start", "app_id", appID)

	_, found, status, outcome, callErr := client.listFind(ctx, appID)

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc list apps end", append(attrs, "error", callErr.Error())...)
		return false, callErr
	}
	client.logger.InfoContext(ctx, "personsvc list apps end", attrs...)
	return found, nil
}

// listFind performs the GET and returns the listed entry for appID (zero value when absent), whether
// it was found, the status (0 when none), an outcome label and an error.
func (client *Client) listFind(ctx context.Context, appID string) (listedApp, bool, int, string, error) {
	request, requestErr := http.NewRequestWithContext(ctx, http.MethodGet, client.baseURL+appsPath, nil)
	if requestErr != nil {
		return listedApp{}, false, 0, "failed", fmt.Errorf("person-service list apps: build request: %w", requestErr)
	}
	client.setAccessHeaders(request)

	response, doErr := client.httpClient.Do(request)
	if doErr != nil {
		return listedApp{}, false, 0, "failed", fmt.Errorf("person-service list apps: request failed: %w", doErr)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResponseBytes))
		return listedApp{}, false, response.StatusCode, "failed",
			fmt.Errorf("person-service list apps: unexpected status %d", response.StatusCode)
	}
	body, readErr := io.ReadAll(io.LimitReader(response.Body, maxListResponseBytes+1))
	if readErr != nil {
		return listedApp{}, false, response.StatusCode, "failed",
			fmt.Errorf("person-service list apps: read body: %w", readErr)
	}
	if len(body) > maxListResponseBytes {
		return listedApp{}, false, response.StatusCode, "failed", errors.New("person-service list apps: body too large")
	}
	var listing listAppsResponse
	if decodeErr := json.Unmarshal(body, &listing); decodeErr != nil {
		return listedApp{}, false, response.StatusCode, "failed",
			fmt.Errorf("person-service list apps: decode body: %w", decodeErr)
	}
	for _, app := range listing.Apps {
		if app.AppID == appID {
			return app, true, response.StatusCode, "found", nil
		}
	}
	return listedApp{}, false, response.StatusCode, "not_found", nil
}

// CreateAppWithDescription registers appID with a display name and an optional description
// (sent as JSON null when nil). 2xx and 409 (already exists) return nil; a blank display name
// returns ErrNameRequired without a request; any other status returns an error naming only the
// status code. A 409 leaves the existing row untouched (its name and description are NOT updated),
// so a caller that needs the final values reads them back with LookupApp. The display name and
// description are never logged.
func (client *Client) CreateAppWithDescription(ctx context.Context, appID string, displayName string, description *string) error {
	if !client.Configured() {
		return ErrNotConfigured
	}
	if strings.TrimSpace(appID) == "" {
		return ErrAppIDRequired
	}
	if strings.TrimSpace(displayName) == "" {
		return ErrNameRequired
	}
	started := time.Now()
	client.logger.InfoContext(ctx, "personsvc create app with description start", "app_id", appID)

	status, outcome, callErr := client.postJSON(ctx, createAppWithDescriptionRequest{
		AppID: appID, DisplayName: displayName, Description: description})

	attrs := []any{"app_id", appID, "outcome", outcome, "duration", time.Since(started).String()}
	if status != 0 {
		attrs = append(attrs, "status", status)
	}
	if callErr != nil {
		client.logger.ErrorContext(ctx, "personsvc create app with description end",
			append(attrs, "error", callErr.Error())...)
		return callErr
	}
	client.logger.InfoContext(ctx, "personsvc create app with description end", attrs...)
	return nil
}

type createAppWithDescriptionRequest struct {
	AppID       string  `json:"app_id"`
	DisplayName string  `json:"display_name"`
	Description *string `json:"description"`
}

// post performs the CreateApp request.
func (client *Client) post(ctx context.Context, appID string, displayName string) (int, string, error) {
	return client.postJSON(ctx, createAppRequest{AppID: appID, DisplayName: displayName})
}

// postJSON POSTs payload to /apps and returns the received status (0 when none), an
// outcome label and an error.
func (client *Client) postJSON(ctx context.Context, payload any) (int, string, error) {
	body, marshalErr := json.Marshal(payload)
	if marshalErr != nil {
		return 0, "failed", fmt.Errorf("person-service create app: encode request: %w", marshalErr)
	}
	request, requestErr := http.NewRequestWithContext(
		ctx, http.MethodPost, client.baseURL+appsPath, bytes.NewReader(body))
	if requestErr != nil {
		return 0, "failed", fmt.Errorf("person-service create app: build request: %w", requestErr)
	}
	request.Header.Set("Content-Type", "application/json")
	if client.accessID != "" {
		request.Header.Set(accessClientIDHeader, client.accessID)
	}
	if client.accessSecret != "" {
		request.Header.Set(accessClientSecretHeader, client.accessSecret)
	}

	response, doErr := client.httpClient.Do(request)
	if doErr != nil {
		return 0, "failed", fmt.Errorf("person-service create app: request failed: %w", doErr)
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResponseBytes))

	switch {
	case response.StatusCode == http.StatusConflict:
		return response.StatusCode, "exists", nil
	case response.StatusCode >= http.StatusOK && response.StatusCode < http.StatusMultipleChoices:
		return response.StatusCode, "created", nil
	default:
		return response.StatusCode, "failed",
			fmt.Errorf("person-service create app: unexpected status %d", response.StatusCode)
	}
}
