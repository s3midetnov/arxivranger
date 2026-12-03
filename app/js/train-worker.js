import { train } from "./lr.js";
self.onmessage = (e) => {
  const { id, ...args } = e.data;
  self.postMessage({ id, ...train(args) });
};
