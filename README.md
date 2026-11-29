# BREZA EDITZ — Cinematic Scroll Portfolio

Official portfolio website for **Arav Gupta** (**BREZA EDITZ**), powered by a synchronized 238-frame scroll-controlled HTML5 Canvas animation and Apple-style centered scroll typography.

## Features
- **238-Frame Scroll-Controlled Canvas (`frames/seq1/`)**: Immediate, smooth forward and reverse frame progression (`ezgif-frame-001.jpg` to `ezgif-frame-238.jpg`) with `createImageBitmap` preloading and LRU caching.
- **Unified Master Timeline**: All centered chapters (Intro, About, Software Arsenal, Creative Skills, Selected Works, Social Media, Tutorial Request Form, and Final Frame) move upward in sync with the 238-frame animation.
- **Tutorial Request Form**: Validated request form integrated into the timeline with duplicate-submission protection and email delivery via FormSubmit (`guptaarav2013@gmail.com`).

## Project Structure
- `index.html` — Main single-timeline portfolio page
- `styles.css` — Responsive dark cinematic & glassmorphism styles
- `app.js` — 238-frame Canvas engine, timeline controller, particles, and form handler
- `capcut-logo.png` — CapCut icon asset
- `frames/seq1/` — 238 sequential frame images (`ezgif-frame-001.jpg`–`238.jpg`)
- `server.ps1` — Optional local PowerShell static HTTP server for Windows testing

## Running Locally (Windows)
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\server.ps1 -Port 8080
```
Then open `http://localhost:8080/`.

## Deploying on GitHub Pages
1. Push this folder to a GitHub repository.
2. Go to **Settings → Pages**.
3. Under **Build and deployment**, select **Deploy from a branch** (`main` / `/ (root)`) and save.
