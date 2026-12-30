# Synology Glass Photos

A fast, minimal web client for Synology Photos, with an interface inspired by iOS.

- Timeline, albums, photo viewer and video, at 120 fps with tens of thousands of photos
- Thumbnails are recompressed and cached in the browser, with a storage limit you choose
- Backs off when the NAS is busy
- A single small server written in Rust, using about 10 MB of memory

## Run

Requires Node.js 22.12 or later and [Rust](https://rustup.rs) to build.

```sh
npm install
cp .env.example .env.local   # set your NAS address
npm run build && npm start   # http://localhost:3210
```

## Run on a Synology NAS

For Intel and AMD models. Nothing else needs installing. Over SSH:

```sh
mkdir -p ~/glass-photos && cd ~/glass-photos
curl -fLO https://raw.githubusercontent.com/MahitMehta/synology-glass-photos/main/deploy/synology.sh
sh synology.sh update        # download the latest build and start it
```

To start it at boot, add a triggered task in DSM's Task Scheduler that runs
`sh ~/glass-photos/synology.sh start` as your user, with the full path in place of `~`.

The app only listens on the NAS itself. Use [Tailscale](https://tailscale.com) for private
access over HTTPS, which browsers require for the thumbnail cache:

```sh
sudo tailscale serve --bg 3210
```

## Development

```sh
npm run mock-nas             # simulated NAS; sign in with demo / demo
NAS_URL=http://127.0.0.1:5055 npm run dev
npm test
```

Next.js builds the interface as static files. The Rust server in `server/` serves them and
passes requests on to the Synology Photos API. `npm run build:nas` builds for the NAS from any machine.

Not affiliated with Synology.
