---
description: GitHub App token — refresh on any 401 or Bad credentials error
---

# Token Refresh

On 401 or "Bad credentials", refresh and retry:

    export GH_TOKEN=$(gh token generate --app-id $APP_ID --installation-id $INSTALL_ID --key $KEY_PATH | jq -r '.token')

For git push, use the token in the URL (one-time, do not save to remote):

    git -c url."https://x-access-token:${GH_TOKEN}@github.com/".insteadOf="https://github.com/" push
