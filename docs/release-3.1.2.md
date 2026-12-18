# ytsave 3.1.2

Try ytsave with Node.js 18 or newer.

```bash
npm install -g ytsave@3.1.2
ytsave "https://youtu.be/YE7VzlLtp-4"
```

- npm installation skips media-tool downloads. Supported single-video MP4 and M4A streams download directly in Node.js.
- MP3 conversion, playlists, and streams that require merging use media tools on demand.
- Terminal progress shows the current file, downloaded size, speed, and time remaining when available. Playlists also show the item number.
- This patch fixes direct MP4 and M4A header validation on Node.js 18.

[Terminal demo and examples](https://github.com/sefakozan/ytsave#ytsave) · [npm package](https://www.npmjs.com/package/ytsave/v/3.1.2)
