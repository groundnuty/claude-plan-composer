---
description: GitHub App token refresh on authentication errors
---

# GitHub App Token Refresh

You authenticate as a GitHub App bot. The token is set in `GH_TOKEN` at session start.

If any `gh` command fails with a 401 or authentication error, refresh the token:

    export GH_TOKEN=$(gh token generate --app-id $APP_ID --installation-id $INSTALL_ID --key $KEY_PATH)

Then retry the failed command.

For git push/pull authentication errors, also update the remote URL:

    git remote set-url origin https://x-access-token:${GH_TOKEN}@github.com/groundnuty/claude-plan-composer.git

This is expected — installation tokens expire after 1 hour. Refreshing is instant.
