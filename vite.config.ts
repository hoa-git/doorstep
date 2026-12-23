import { defineConfig } from 'vite';
// Served from GitHub Pages at /doorstep/; override with BASE=/ for a root deploy.
export default defineConfig({ base: process.env.BASE ?? '/doorstep/' });
