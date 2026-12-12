# 🍃 Leaf Worm

A colourful worm game. Eat leaves to grow, and avoid poison, walls and other worms.

## Single player (no server)

Open `index.html` directly in a browser by double-clicking it.

## Multiplayer over the network

Needs [Node.js](https://nodejs.org) 18 or newer. No `npm install` is needed.

```bash
node server.js
```

The server prints the addresses to use:

```
On this computer:   http://localhost:8080
For other players:  http://192.168.x.x:8080
```

Other players on the same network open the second address in their browser,
type a name and join. Use `PORT=3000 node server.js` to pick another port.
Stop the server with `Ctrl+C`.

### Rules

- Steer with the arrow keys or W A S D.
- Leaf: +1 length, +10 points. Every 5 leaves eaten, one more leaf grows on the board
  (up to 12 extra; in single player up to 6 leaves at once).
- When a worm dies, its body turns into golden leaves that wither after 20 seconds.
- Poison mushroom, wall or your own tail: you die.
- **If your head hits another worm, you die.** The other worm survives and gets +25 points.
- Two heads entering the same cell: both worms die.
- After dying, press Enter or Space to respawn. A new worm waits in place until you
  press an arrow key, or for 3 seconds.
- Up to 8 players at once. The single-player version is also served at `/solo`.

### Notes

- The server decides everything (movement, collisions, scoring) 9 times a second,
  so every player sees the same game and nobody can cheat by editing their page.
- If players can't connect, check that the macOS firewall allows incoming connections
  for `node` (System Settings → Network → Firewall).
- Players outside your local network need port forwarding on your router.
  Don't expose it to the internet without thinking about it: there are no accounts or passwords.
