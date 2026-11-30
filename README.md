# E91丨QKD Simulator

An interactive Next.js simulator for entanglement-based quantum key
distribution. It models correlated and anticorrelated Bell-pair measurements,
disjoint Bell-test and key-generation angle pools, and progressive key
generation.

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Use `npm run build` and
`npm start` for a production build.

## Simulation notes

- Configure the Bell-test and key-generation angle pools before starting a
  run. Analyzer orientations use 22.5° steps modulo 180°, so equivalent
  orientations are listed once. The default Bell pool uses Alice settings 0°
  and 90° with Bob settings 45° and 135°; all cross-pairs are generated. The
  default key pool contains equal-angle pairs at each of the eight unique
  settings. A pair cannot belong to both pools, and unassigned generated pairs
  are discarded.
- Choose Manual or Auto polarizer-angle selection before starting. Manual mode
  uses the interactive dials. Auto mode draws Alice's and Bob's settings
  independently from the unique angles assigned to the Bell-test and
  key-generation pools, using the same environmental-seeded random generator.
- The optional iteration target accepts whole numbers from 1 to 256; leaving
  it blank runs up to the 256-pair limit. A run pauses after completing the
  target count. To continue without losing results or the random stream, raise
  the target above the completed count or clear it, then choose Continue.
  Larger targets speed up the visualization, down to one second per pair.
  Stop lets the current pair finish before pausing.
- Angle pairs and the correlation mode are locked for each generated
  measurement. The simulation samples joint outcomes before showing either
  detection, so the Alice-first animation does not imply instantaneous
  communication.
- Correlated measurements use the model correlation `E = +cos(Δ)` and
  anticorrelated measurements use `E = -cos(Δ)`. Bob's key-pool bit is
  mode-corrected; Bell-test correlations use the raw outcomes.
- Eve can be enabled for a transmission. She intercepts Bob's original photon,
  removes it from the path, and sends a replacement with an independently
  sampled analyzer-axis direction.
- Completed measurements remain in a private in-memory result set until the
  user starts the sequential Compare stage. The table assigns Bell-test, key,
  or discard status. The CHSH check computes empirical correlations for the
  Bell pool and compares its S value to the classical bound of 2. A measured
  violation unlocks only the separate key-pool results.
- Reset starts a fresh transmission and clears the previous run's temporary
  measurements, comparison, and security-check state.
- The moving polarization marker is only a visualization; it is not presented
  as a definite, independently measurable photon polarization.
- On each run the client samples high-resolution timing and requests
  current weather for five generated coordinates from Open-Meteo through
  `/api/weather`. The material is SHA-256 hashed and used as an HMAC-SHA-256
  counter-generator seed. If weather retrieval fails, Web Crypto generates a
  fallback seed and the UI labels the source. Neither source is a physical
  quantum random-number generator.
- The displayed CHSH uncertainty is an approximate finite-sample estimate.
  This is a statistical educational simulator, not a loophole-free Bell test
  or a production key-exchange system.
