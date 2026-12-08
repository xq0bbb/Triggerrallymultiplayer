Trigger Rally Online Edition
============================

http://triggerrally.com

Current status
--------------

The game currently runs fully client-side.  
No MongoDB or server setup is required to run the game.  
Tracks and runs are stored locally (IndexedDB).  
Tracks and runs can be shared via JSON files.  
Online leaderboards are not available; see **Multiplayer** below for real-time racing.  
  
Run with a static file server (examples: `npx serve .` or `python -m http.server`)

Multiplayer
-----------

Real-time racing with up to 8 players per room. Each player simulates their own car
locally and streams its state to a small Node server, which relays it to the room.
The countdown is synchronised, other drivers appear as named cars, and a live
standings panel and results screen are shown.

```sh
cd multiplayer
npm install
npm start            # serves the game AND the multiplayer relay on http://localhost:3000
```

Open `http://localhost:3000`, click **Multiplayer** (bottom right), enter a name and a room
code (leave it blank to create a room), and share the code. The host picks the track and
presses **Start race**. Friends on the same network can join via `http://<your-ip>:3000`;
for play over the internet, forward the port or run the server on a VPS (put it behind a
TLS proxy if the page is served over https - the client then uses `wss://` automatically).

If the game is hosted somewhere else (e.g. GitHub Pages), run the server separately and type
its address under **Advanced** in the Multiplayer panel.

Notes: `PORT` sets the port. Cars don't collide with each other (like a rally stage),
restarting is disabled during a race, and all players race the built-in tracks.
Code: `multiplayer/server.js` (server), `server/public/scripts/mp/multiplayer.js` (client).

Code structure
--------------

Trigger Rally uses JavaScript on both the client and server.

All code now lives under [server/](https://github.com/CodeArtemis/TriggerRally/tree/v3/server).  
Client-only code is in [server/public/scripts/](https://github.com/CodeArtemis/TriggerRally/tree/v3/server/public/scripts)  
Shared code is in [server/shared/](https://github.com/CodeArtemis/TriggerRally/tree/v3/server/shared)  


On the server, we use the node.js module system ('require').  
Run `server/build/build.sh` to build production-mode JS bundles.

Copyright & License
-------------------

Copyright (c) 2012-2013 [Code Artemis](https://github.com/CodeArtemis) unless otherwise attributed.

See [LICENSE.md](LICENSE.md).

Legacy server setup
-------------------

Install MongoDB
```sh
cd server
npm i -g babel-cli
npm i
npm start
```
