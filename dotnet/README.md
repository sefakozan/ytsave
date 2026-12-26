# ytsave

Download YouTube videos, playlists and audio from the terminal. This .NET 10 tool includes the ytsave JavaScript CLI. Install Node.js 18 or newer and make sure `node` is on your PATH. No separate npm installation of ytsave is required.

```sh
dotnet tool install --global ytsave
ytsave --version
ytsave
```

Run `ytsave --help` for options. Press Space to pause or resume and Ctrl+C to cancel. Run the same command again to resume a partial download. The CLI provisions yt-dlp and FFmpeg on demand.

If you already use the npm package, both tools provide the same `ytsave` command. Check your PATH to see which one runs.

[Usage and troubleshooting](https://github.com/sefakozan/ytsave#readme) · [Türkçe](https://github.com/sefakozan/ytsave/blob/main/README.tr.md)
