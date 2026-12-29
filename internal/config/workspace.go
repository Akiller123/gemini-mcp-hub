package config

import "context"

type workspaceKey struct{}

// WithWorkspace keeps relative paths stable across a tool call and its nested pipeline.
// Only the server supplies the default directory. Access policies are always read live.
func WithWorkspace(ctx context.Context, dir string) context.Context {
	return context.WithValue(ctx, workspaceKey{}, dir)
}

func (c Config) Workspace(ctx context.Context) string {
	if dir, ok := ctx.Value(workspaceKey{}).(string); ok && dir != "" {
		return dir
	}
	return c.DefaultWorkspaceDir
}
