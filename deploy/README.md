# Private Zuse VM

This package runs the built UI, API and worker on one dedicated Ubuntu VM with local Docker. Start with an SSH tunnel and your own test repository. Keep the web, database, storage and Redis ports closed at the cloud firewall. Restrict inbound SSH to your IP. Docker access gives the host services extensive privileges. Keep this deployment private until the isolation review in the main repository is complete.

## On Windows

From the project root run `npm run deploy:pack`. It builds the current files, including uncommitted source. Transfer only the archive and checksum. No Git remote is needed. To rehearse on a development machine with dependencies installed and Docker running, run `npm run sandbox:build` if the current image is missing, then `npm run deploy:smoke`. This uses a unique Compose project on ports 13001, 25432, 26379 and 29000. It uses fake model credentials and removes its test volumes on exit.

```powershell
$server = 'REPLACE_WITH_VM_IP'
$key = 'C:\path\to\your-private.key'
scp -i $key .\dist\zuse-host.tar.gz .\dist\zuse-host.tar.gz.sha256 "ubuntu@${server}:"
ssh -i $key -L 127.0.0.1:13001:127.0.0.1:13001 "ubuntu@$server"
```

## First install on Ubuntu

Use a fresh VM with Git, Node 22.19+ or Node 24 LTS installed at /usr/bin/node, npm, Docker Engine and Compose v2.24.4 or newer. Build the tools image on the destination architecture. Verify the checksum before extracting.

```bash
set -e
cd "$HOME"
sha256sum -c zuse-host.tar.gz.sha256
/usr/bin/node -v
sudo docker compose version
sudo systemctl enable --now docker
sudo useradd --system --create-home --user-group --shell /usr/sbin/nologin zuse
sudo install -d -m 0755 -o ubuntu -g ubuntu /opt/zuse
sudo install -d -m 0700 -o zuse -g zuse /etc/zuse
tar -xzf zuse-host.tar.gz -C /opt/zuse
cd /opt/zuse
npm ci --omit=dev --ignore-scripts
sudo npm run sandbox:build
sudo -u zuse /usr/bin/node deploy/host.mjs init
sudo -u zuse nano /etc/zuse/host.env
```

Set ZUSE_MODEL, ZUSE_API_KEY and the provider's context and output limits. Model usage may incur charges. For an infrastructure-only rehearsal, set ZUSE_MODEL=fixture, ZUSE_API_KEY=unused and ZUSE_BASE_URL=http://127.0.0.1:1/v1. That configuration cannot answer prompts. Save with Ctrl+O, Enter, Ctrl+X. Do not put a .env in /opt/zuse. Init refuses to overwrite the file. Keep a secure backup of /etc/zuse including its encryption key, the database and checkpoint objects before upgrades.

```bash
cd /opt/zuse
sudo -u zuse /usr/bin/node deploy/host.mjs check
sudo install -m 0644 deploy/zuse.service deploy/zuse@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now zuse.service
node deploy/host.mjs status
```

Startup runs Compose, applies checksummed SQL migrations, initializes the bucket and starts the API and worker. Allow the worker time to register, then repeat the status command if needed. Check `sudo journalctl -u zuse -u zuse@api -u zuse@worker -n 60` if startup fails. Readiness covers the worker heartbeat and infrastructure. It does not call the model.

While the SSH connection is open, visit http://127.0.0.1:13001 on Windows. Read ZUSE_API_TOKEN privately from /etc/zuse/host.env to sign in. Never share this token. The only staging workspace is the bundled fixture. Sandbox package and shell networking defaults to offline. The agent's separate web tools have their own policy.

## Operations

- `sudo systemctl restart zuse` reapplies migrations and reloads settings. `sudo systemctl stop zuse` stops the API and workers, leaving storage running. Use `sudo systemctl disable --now zuse` to prevent automatic startup too.
- For a full shutdown, stop the service first. From /opt/zuse run `sudo docker compose --env-file /etc/zuse/host.env -p zuse-host -f compose.yaml -f deploy/compose.yaml stop`. Preserve the named volumes. Avoid local-development startup commands on the host.
- For a replacement release, stop the service, unpack into a fresh directory, install dependencies, rebuild the sandbox image, switch /opt/zuse to the new release, reinstall the units and restart. Keep /etc/zuse and the Compose project name unchanged.
- For GitHub staging after configuring a restricted HTTPS reverse proxy, use a separate GitHub App with callback https://YOUR-HOST/auth/github/callback. In host.env set NODE_ENV=production, ZUSE_AUTH_MODE=github, remove the development token, and supply the commented GitHub settings. The origin must match the HTTPS hostname. Protect the PEM with mode 600 and ownership zuse. Preserve the Host header and stream event responses without buffering. Run check and restart. GitHub mode allows authenticated accounts, so restrict ingress before enabling it. No proxy, public DNS or invite policy is installed by this package.
