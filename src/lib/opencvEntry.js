// Lazy-loaded entry for OpenCV.js — import ONLY via dynamic import() from detectCard.js.
// opencv-js is a CommonJS/UMD module whose module.exports is a Promise; importing its namespace
// dynamically can yield a *thenable* namespace (interop copies `then`), which breaks `await import()`.
// Re-exporting only `default` from an ESM shim keeps the namespace non-thenable.
import cv from '@techstark/opencv-js'
export default cv
