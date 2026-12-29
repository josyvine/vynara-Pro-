// Optional Option B Go module for embedding ngrok-go directly into tunnel.aar.
// Build with:
//   go mod init vynarapro/tunnel
//   go get golang.ngrok.com/ngrok/v2
//   gomobile bind -target=android -androidapi=29 -ldflags="-extldflags=-Wl,-z,max-page-size=16384" ./tunnel
// Copy the resulting tunnel.aar into app/libs/ and uncomment the dependency in app/build.gradle.kts.
package tunnel

import (
	"context"
	"fmt"
	"sync"

	"golang.ngrok.com/ngrok/v2"
)

var (
	lifecycleMu sync.Mutex
	mu          sync.Mutex
	cancel      context.CancelFunc
	activeFwd   ngrok.EndpointForwarder
	activeAgent ngrok.Agent
)

func closeSession(c context.CancelFunc, f ngrok.EndpointForwarder, a ngrok.Agent) {
	if c != nil {
		c()
	}
	if f != nil {
		_ = f.Close()
	}
	if a != nil {
		_ = a.Disconnect()
	}
}

// Start launches an ngrok forwarder from the user's static domain to http://127.0.0.1:8080.
func Start(authtoken string, domain string) error {
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()

	// Cleanly close/disconnect any prior session before creating a new agent/forwarder.
	Stop()

	ctx, c := context.WithCancel(context.Background())
	agent, err := ngrok.NewAgent(ngrok.WithAuthtoken(authtoken))
	if err != nil {
		c()
		return fmt.Errorf("ngrok agent init failed: %w", err)
	}
	opts := []ngrok.EndpointOption{
		ngrok.WithUpstream("http://127.0.0.1:8080"),
	}
	if domain != "" {
		opts = append(opts, ngrok.WithURL(domain))
	}
	fwd, err := agent.Forward(ctx, opts...)
	if err != nil {
		c()
		_ = agent.Disconnect()
		return fmt.Errorf("ngrok forward failed: %w", err)
	}
	mu.Lock()
	cancel = c
	activeFwd = fwd
	activeAgent = agent
	mu.Unlock()
	return nil
}

// Stop tears down the active ngrok forwarder and agent synchronously so the domain releases immediately.
func Stop() {
	mu.Lock()
	c, f, a := cancel, activeFwd, activeAgent
	cancel = nil
	activeFwd = nil
	activeAgent = nil
	mu.Unlock()
	closeSession(c, f, a)
}
