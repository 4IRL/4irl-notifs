//go:build integration

package integration

// Live-stack test of the named test send (to.destination with ?wait=) to an active app-owned business
// destination. The destination is an ntfy topic under the app's prefix: unlike a webhook, the local stack can
// actually deliver to it, so the answer is the delivered state rather than a blocked address.

import (
	"context"
	"fmt"
	"net/http"
	"os/exec"
	"regexp"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

func TestNamedSendWithWaitDeliversToAnActiveAppOwnedDestination(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	ntfyName := rig.appA + "_push"
	topic := rig.appA + "-alerts"
	status, body := rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": ntfyName, "type": registry.TypeNtfy, "kind": registry.KindBusiness,
		"config":  map[string]string{"topic": topic},
		"secrets": map[string]string{"access_token": writableNtfyToken(testInstance)},
	})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, ntfyName)
	}
	requireStatus(testInstance, "create app-owned ntfy destination", status, http.StatusCreated, body)

	idempotencyKey := "it-" + randomSuffix(testInstance)
	registerMessageCleanup(testInstance, rig.appA, idempotencyKey)
	send := map[string]any{
		"app_id":          rig.appA,
		"channel":         "it_" + randomSuffix(testInstance),
		"idempotency_key": idempotencyKey,
		"payload":         map[string]any{"n": 1},
		"display":         map[string]any{"title": "named test send"},
		"to":              map[string]string{"destination": ntfyName},
	}
	status, body = apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("%s?wait=%d", messagesPath, submitWaitSeconds), send)
	requireStatus(testInstance, "POST named send with ?wait", status, http.StatusAccepted, body)
	var submitted submitResponse
	decodeBody(testInstance, "named send", body, &submitted)
	if len(submitted.Message.Deliveries) != 1 || submitted.Message.Deliveries[0].State != sinkDeliveredState {
		testInstance.Fatalf("deliveries = %+v, want one %q (body: %s)", submitted.Message.Deliveries, sinkDeliveredState, body)
	}
	if submitted.Message.Deliveries[0].Destination != ntfyName {
		testInstance.Fatalf("delivery destination = %q, want %q", submitted.Message.Deliveries[0].Destination, ntfyName)
	}
}

// ntfyTokenOutput matches the access token `ntfy token add` prints.
var ntfyTokenOutput = regexp.MustCompile(`tk_[a-z0-9]{29}`)

// writableNtfyToken creates a throwaway admin user in the local ntfy container, mints an access token for it
// and returns the token. The user is deleted when the test ends. The local ntfy denies anonymous writes, so a
// destination needs a token before its delivery can succeed.
func writableNtfyToken(testInstance *testing.T) string {
	testInstance.Helper()
	containerID, resolveErr := resolveServiceContainer(execRunner, ntfyContainerEnv, ntfyServiceName)
	if resolveErr != nil {
		testInstance.Fatalf("resolve ntfy container: %v", resolveErr)
	}
	user := "itnamed" + randomSuffix(testInstance)
	run := func(extraArgs ...string) string {
		commandCtx, cancelCommand := context.WithTimeout(context.Background(), dockerCommandLimit)
		defer cancelCommand()
		args := append([]string{"exec", "-e", "NTFY_PASSWORD=itnamed-password-0123456789"}, extraArgs...)
		output, runErr := exec.CommandContext(commandCtx, "docker", args...).CombinedOutput()
		if runErr != nil {
			testInstance.Fatalf("docker %v failed: %v\noutput: %s", extraArgs, runErr, output)
		}
		return string(output)
	}
	run(containerID, "ntfy", "user", "add", "--role=admin", user)
	testInstance.Cleanup(func() {
		commandCtx, cancelCommand := context.WithTimeout(context.Background(), dockerCommandLimit)
		defer cancelCommand()
		if output, runErr := exec.CommandContext(commandCtx, "docker", "exec", containerID,
			"ntfy", "user", "del", user).CombinedOutput(); runErr != nil {
			testInstance.Errorf("deleting ntfy user %s: %v\noutput: %s", user, runErr, output)
		}
	})
	token := ntfyTokenOutput.FindString(run(containerID, "ntfy", "token", "add", user))
	if token == "" {
		testInstance.Fatalf("no access token in the output of `ntfy token add %s`", user)
	}
	return token
}
