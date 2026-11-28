export function classifyDockerFailure(details, context = {}) {
  if (/WSL 2 distro|WSL integration|activate the WSL integration/i.test(details)) {
    return (
      "Docker Desktop WSL integration is disabled for this distribution. " +
      "Enable it in Docker Desktop > Settings > Resources > WSL Integration, " +
      "then start a fresh WSL/Codex session."
    );
  }
  if (/permission denied.*docker(?: API|\.sock)/is.test(details)) {
    if (context.codexSandbox) {
      return (
        "the Codex sandbox blocks access to the Docker socket. Rerun this same " +
        "command with approved host permissions before treating Docker as unavailable."
      );
    }
    return (
      "this session cannot access the Docker socket. Ensure the user belongs to " +
      "the docker group, then start a fresh WSL/Codex session."
    );
  }
  if (/cannot connect|daemon.*not running|connection refused/is.test(details)) {
    return "Docker Desktop is not running or its engine is not ready.";
  }
  return "`docker version` could not reach the Docker engine.";
}
