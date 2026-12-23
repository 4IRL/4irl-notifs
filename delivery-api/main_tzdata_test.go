package main

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// The alpine runtime image has no system tzdata, so main must link time/tzdata.
func TestMainLinksTzdata(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, "go", "list", "-deps", ".")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps . failed (is the test running from the delivery-api module directory?): %v\n%s", err, output)
	}
	for _, line := range strings.Split(string(output), "\n") {
		if strings.TrimSpace(line) == "time/tzdata" {
			return
		}
	}
	t.Fatal("time/tzdata is not linked into the delivery-api main package")
}
