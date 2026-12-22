package httpapi

import "net/http"

// pathValueSharedAppID is the {app_id} path wildcard of the shared-apps DELETE route.
const pathValueSharedAppID = "app_id"

// sharedAppRequestBody is the POST /v1/admin/destinations/{name}/shared-apps body.
type sharedAppRequestBody struct {
	AppID string `json:"app_id"`
}

// handleAddSharedApp serves POST /v1/admin/destinations/{name}/shared-apps: the operator lets another app
// use an app-owned destination. Apps can never reach it (admin routes only).
func (server *Server) handleAddSharedApp(responseWriter http.ResponseWriter, request *http.Request) {
	name, ok := server.pathDestinationName(responseWriter, request)
	if !ok {
		return
	}
	var body sharedAppRequestBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}
	view, err := server.registry.AddSharedApp(request.Context(), name, body.AppID)
	if err != nil {
		server.writeServiceError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, destinationResponseBody{Destination: view})
}

// handleRemoveSharedApp serves DELETE /v1/admin/destinations/{name}/shared-apps/{app_id}: refused with 409
// while the app's checks or routes still link the destination.
func (server *Server) handleRemoveSharedApp(responseWriter http.ResponseWriter, request *http.Request) {
	name, ok := server.pathDestinationName(responseWriter, request)
	if !ok {
		return
	}
	view, err := server.registry.RemoveSharedApp(request.Context(), name, request.PathValue(pathValueSharedAppID))
	if err != nil {
		server.writeServiceError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, destinationResponseBody{Destination: view})
}
