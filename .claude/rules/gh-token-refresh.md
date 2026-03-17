---
description: GitHub App token — refresh on any 401 or Bad credentials error
---

# Token Refresh

On 401 or "Bad credentials", refresh and retry:

    export GH_TOKEN=$(gh token generate --app-id $APP_ID --installation-id $INSTALL_ID --key $KEY_PATH | jq -r '.token')
    git remote set-url origin https://x-access-token:${GH_TOKEN}@github.com/groundnuty/claude-plan-composer.git
