# Geist Mono

Latin subset, weights 400 and 500, from `@fontsource/geist-mono` 5.3.0. The WOFF2 files total 19,980 bytes before base64 encoding. License is in this folder.

bb 0.49.0's plugin builder has no `.woff2` loader. Keep these fonts as CSS data URLs so `bb plugin build` bundles them. To update, take only `files/geist-mono-latin-{400,500}-normal.woff2` from the npm tarball and encode them into the two `@font-face` rules in `geist-mono.css`. Do not add the full font package as a runtime dependency.
