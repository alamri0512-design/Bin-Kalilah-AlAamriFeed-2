import {defineConfig} from 'vite';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('./',import.meta.url));
export default defineConfig({
  root,envDir:false,publicDir:'public',
  server:{host:'127.0.0.1',strictPort:true,fs:{strict:true,allow:[root]}},
  build:{sourcemap:false,assetsInlineLimit:0,rollupOptions:{output:{chunkFileNames:'assets/[name]-[hash].js'}}}
});
