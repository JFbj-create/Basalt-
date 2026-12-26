Basalt is a Windows desktop fork of the Strata v0.2.34 client. Keep upstream MIT attribution and the source commit recorded in SOURCE-NOTES.md.

The frontend is in host/src, the Node host in host/server, and the Tauri shell in desktop/src-tauri. Basalt-specific engine and update adapters use the basalt- prefix. Internal STRATA_* protocol keys and the existing BasaltLauncher profile path are compatibility interfaces.

Run host typecheck, build and the basalt-adapter, basalt-migration and basalt-updates Node tests for client changes. Run cargo test for Rust changes. Upstream GPU-engine and terminal checks refer to components outside this client fork and cannot run from this checkout.

Never commit user profiles, chats, API keys, release signing private keys, models, node_modules, compiled runtimes or target directories. Runtime dependencies are fetched with the hashes in runtime-manifest.json. Keep signed desktop updates and SHA-256 engine validation intact.
