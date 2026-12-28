import {defineConfig} from 'vite';
// The phone page packed into the Android app. PhoneShell serves exactly /index.html, /phone.js and
// /phone.css from assets/phone at https://phone.k.invalid with CSP script-src 'self', so the build is one
// module script, one stylesheet, no dynamic chunks, no inline script and no other files.
// Build: node <K>/node_modules/vite/bin/vite.js build --config vite.phone.config.mjs
export default defineConfig({
  root: 'frontend/phone',
  base: '/',
  publicDir: false,
  build: {
    outDir: '../../android/assets/phone',
    emptyOutDir: false, // the three fixed names are overwritten in place
    sourcemap: false,
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      output: {codeSplitting: false, entryFileNames: 'phone.js', assetFileNames: 'phone[extname]'}
    }
  }
});
