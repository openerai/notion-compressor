[README.md](https://github.com/user-attachments/files/27765605/README.md)
# Notion Compressor

Notion Compressor is a local desktop app that reduces image and video files so they stay under a 4.7 MB attachment limit.

It is designed for quick drag-and-drop use: drop a file, choose where to save it, and get a `*_resize` output file that is small enough for Notion.

## Features

- Compress images and videos under the 4.7 MB limit
- Drag-and-drop file input
- Optional custom output folder
- Automatic output naming: `original-name_resize.ext`
- Image output as WebP when compression is needed
- Video output as MP4/H.264
- Bundled FFmpeg/FFprobe in packaged builds
- Local-only processing: files stay on your computer

## Supported Files

Images:

```text
png, jpg, jpeg, webp, tif, tiff
```

Videos:

```text
mp4, mov, mkv, avi, webm, m4v
```

Animated GIF files are treated as video-like inputs.

## Output Rules

The app keeps the original file untouched and creates a new file.

Examples:

```text
photo.jpg      -> photo_resize.webp
clip.mov       -> clip_resize.mp4
already-small.png -> already-small_resize.png
```

If a file is already under the target size, it is copied without recompression.

## Development

Install dependencies:

```powershell
npm.cmd install
```

Start the Electron app:

```powershell
npm.cmd start
```

## Build

Create a Windows build:

```powershell
npm.cmd run build
```

The unpacked app is generated here:

```text
dist\win-unpacked\Notion Compressor.exe
```

## Sharing

For simple sharing, ZIP the unpacked build folder:

```text
dist\win-unpacked
```

This project also includes a helper script target for creating a ZIP:

```powershell
npm.cmd run package:zip
```

The ZIP is written to:

```text
dist\Notion-Compressor-win-unpacked.zip
```

Users can unzip it and run:

```text
Notion Compressor.exe
```

Packaged builds include the app runtime and bundled FFmpeg/FFprobe, so users should not need to install Node.js or FFmpeg separately.

## Troubleshooting

### Installer build fails on Windows

On some Windows systems, `electron-builder` may fail while creating an installer because symbolic link creation is blocked by user permissions.

The unpacked app can still be used:

```text
dist\win-unpacked\Notion Compressor.exe
```

You can share the `win-unpacked` folder or the ZIP created with:

```powershell
npm.cmd run package:zip
```

### Security warning on first launch

Windows may show a SmartScreen warning for unsigned builds. This is expected for local, unsigned apps. Code signing can be added later if the app is distributed publicly.

### Very long videos

Very long videos may require heavy compression to fit under 4.7 MB. The app prioritizes meeting the size limit, so visual quality may drop when the source file is long or very large.

## Image mode: resize only

In **Image mode**, pick **해상도만 줄이기** to shrink images to exactly the
Resolution % of their current size, encoded once at the chosen Quality (PNG stays
lossless). There is no 4.7 MB target in this mode and no 2560px cap. Videos still
use the 4.7 MB target.

## Auto-update

The installed app checks GitHub Releases on every launch, downloads a newer
version in the background, and offers to restart. Choosing "나중에" installs it
when the app is closed. Publish a release by pushing a `v*` tag.

## Project Structure

```text
main.js              Electron main process
preload.js           Safe renderer bridge
src/                 Compression logic
renderer/            App UI
build/               App icon assets
dist/                Generated builds
```

## Notes

This app runs locally. It does not upload files to a server.
