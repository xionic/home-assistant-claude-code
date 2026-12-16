// `node --import <this> server/index.js` — swaps the Agent SDK for hunt-sdk.mjs.
import { register } from 'node:module';
register(new URL('./hooks.mjs', import.meta.url));
