"use client";

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  correctedBobBit,
  measureEntangledPairAtAngles,
  type EntanglementMode,
} from "@/lib/entanglement";
import {
  initializeRandomness,
  type RandomnessDetails,
  type RandomnessEngine,
} from "@/lib/randomness";

const ITERATION_LIMIT = 256;
const ANALYZER_ANGLE_STEP = 22.5;
const ANALYZER_ANGLE_PERIOD = 180;
const ANALYZER_ANGLES = Array.from(
  { length: ANALYZER_ANGLE_PERIOD / ANALYZER_ANGLE_STEP },
  (_, index) => index * ANALYZER_ANGLE_STEP,
);
const DEFAULT_BELL_ALICE_ANGLES = [0, 90];
const DEFAULT_BELL_BOB_ANGLES = [45, 135];
const MIN_PAIR_DURATION_MS = 1_000;
const MAX_PAIR_DURATION_MS = 3_060;

interface AnglePair {
  alice: number;
  bob: number;
}

type PairPool = "bell" | "key" | "discard";

interface MeasurementRecord {
  iteration: number;
  aliceAngle: number;
  bobAngle: number;
  pool: PairPool;
  mode: EntanglementMode;
  aliceBit: 0 | 1;
  bobRaw: 0 | 1;
  bobCorrected: 0 | 1;
  eveIntercepted: boolean;
  eveAngle?: number;
  randomValues: {
    alice: number;
    relation: number;
    angleSelection?: [number, number];
    evePolarization?: number;
    bobMeasurement: number;
    visuals: [number, number];
  };
  completed: true;
}

interface ComparisonRow extends MeasurementRecord {
  status: PairPool;
}

interface ActivePair {
  iteration: number;
  aliceAngle: number;
  bobAngle: number;
  pool: PairPool;
  mode: EntanglementMode;
  eveIntercepted: boolean;
  aliceBit: 0 | 1;
  bobRaw: 0 | 1;
  bobCorrected: 0 | 1;
  aliceRandom: number;
  relationRandom: number;
  bobRandom: number;
  eveRandom?: number;
  eveAngle?: number;
  angleSelectionSamples?: [number, number];
  aliceVisualAngle: number;
  bobVisualAngle: number;
  animationScale: number;
  phase: "traveling" | "intercepted" | "replacement" | "measured";
  aliceMeasured: boolean;
};

interface SecurityResult {
  chsh: number | null;
  standardError: number | null;
  bellSamples: number;
  quartetsConfigured: number;
  correlations: PairCorrelation[];
  bestQuartet: ChshQuartetResult | null;
  passed: boolean;
  message: string;
}

interface PairCorrelation {
  pair: AnglePair;
  value: number;
  samples: number;
}

interface ChshQuartetResult {
  aliceAngles: [number, number];
  bobAngles: [number, number];
  signs: [number, number, number, number];
  samples: [number, number, number, number];
}

const CHSH_SIGN_PATTERNS: [number, number, number, number][] = [
  [1, 1, 1, -1],
  [1, 1, -1, 1],
  [1, -1, 1, 1],
  [-1, 1, 1, 1],
];

function normalizeAngle(angle: number) {
  return ((angle % ANALYZER_ANGLE_PERIOD) + ANALYZER_ANGLE_PERIOD) %
    ANALYZER_ANGLE_PERIOD;
}

function normalizeVisualizationAngle(angle: number) {
  return ((angle % 360) + 360) % 360;
}

function isValidIterationLimit(value: string) {
  if (value === "") return true;
  if (!/^\d+$/.test(value)) return false;
  const limit = Number(value);
  return limit >= 1 && limit <= ITERATION_LIMIT;
}

function iterationTarget(value: string) {
  return value === "" ? ITERATION_LIMIT : Number(value);
}

function pairAnimationScale(target: number, eveIntercepted: boolean) {
  const targetDuration =
    MAX_PAIR_DURATION_MS -
    ((target - 1) / (ITERATION_LIMIT - 1)) *
      (MAX_PAIR_DURATION_MS - MIN_PAIR_DURATION_MS);
  const nominalDuration = eveIntercepted ? 3_060 : 2_510;
  return targetDuration / nominalDuration;
}

function anglePairKey(pair: AnglePair) {
  return `${normalizeAngle(pair.alice)}:${normalizeAngle(pair.bob)}`;
}

function angleSettingsKey(aliceAngles: number[], bobAngles: number[]) {
  return `${aliceAngles.join(",")}|${bobAngles.join(",")}`;
}

function haveSameAngleSet(aliceAngles: number[], bobAngles: number[]) {
  const aliceSet = new Set(aliceAngles.map(normalizeAngle));
  const bobSet = new Set(bobAngles.map(normalizeAngle));
  return (
    aliceSet.size === bobSet.size &&
    [...aliceSet].every((angle) => bobSet.has(angle))
  );
}

function formatAngle(angle: number) {
  return `${Number.isInteger(angle) ? angle : angle.toFixed(1)}°`;
}

function createAnglePairs(aliceAngles: number[], bobAngles: number[]) {
  return aliceAngles.flatMap((alice) =>
    bobAngles.map((bob) => ({ alice, bob })),
  );
}

function mergeAnglePairs(existing: AnglePair[], additions: AnglePair[]) {
  const merged = [...existing];
  const seen = new Set(existing.map(anglePairKey));
  for (const pair of additions) {
    const key = anglePairKey(pair);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(pair);
    }
  }
  return merged;
}

function hasCompleteChshQuartet(pairs: AnglePair[]) {
  const aliceAngles = [...new Set(pairs.map((pair) => normalizeAngle(pair.alice)))];
  const bobAngles = [...new Set(pairs.map((pair) => normalizeAngle(pair.bob)))];
  const availablePairs = new Set(pairs.map(anglePairKey));
  for (let aliceFirst = 0; aliceFirst < aliceAngles.length; aliceFirst += 1) {
    for (let aliceSecond = aliceFirst + 1; aliceSecond < aliceAngles.length; aliceSecond += 1) {
      for (let bobFirst = 0; bobFirst < bobAngles.length; bobFirst += 1) {
        for (let bobSecond = bobFirst + 1; bobSecond < bobAngles.length; bobSecond += 1) {
          if (
            [
              { alice: aliceAngles[aliceFirst], bob: bobAngles[bobFirst] },
              { alice: aliceAngles[aliceFirst], bob: bobAngles[bobSecond] },
              { alice: aliceAngles[aliceSecond], bob: bobAngles[bobFirst] },
              { alice: aliceAngles[aliceSecond], bob: bobAngles[bobSecond] },
            ].every((pair) => availablePairs.has(anglePairKey(pair)))
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function calculateChshResult(
  records: MeasurementRecord[],
  bellPairs: AnglePair[],
): SecurityResult {
  const bellRecords = records.filter((record) => record.pool === "bell");
  const grouped = new Map<string, number[]>();
  for (const record of bellRecords) {
    const key = anglePairKey({
      alice: record.aliceAngle,
      bob: record.bobAngle,
    });
    const outcomes = grouped.get(key) ?? [];
    outcomes.push(record.aliceBit === record.bobRaw ? 1 : -1);
    grouped.set(key, outcomes);
  }

  const correlations: PairCorrelation[] = bellPairs.map((pair) => {
    const outcomes = grouped.get(anglePairKey(pair)) ?? [];
    return {
      pair,
      samples: outcomes.length,
      value: outcomes.length
        ? outcomes.reduce((sum, outcome) => sum + outcome, 0) / outcomes.length
        : 0,
    };
  });
  const correlationByPair = new Map(
    correlations.map((correlation) => [
      anglePairKey(correlation.pair),
      correlation,
    ]),
  );
  const aliceAngles = [...new Set(bellPairs.map((pair) => normalizeAngle(pair.alice)))];
  const bobAngles = [...new Set(bellPairs.map((pair) => normalizeAngle(pair.bob)))];
  const configuredQuartets: {
    theoreticalMagnitude: number;
    quartet: ChshQuartetResult;
  }[] = [];

  for (let aliceFirst = 0; aliceFirst < aliceAngles.length; aliceFirst += 1) {
    for (let aliceSecond = aliceFirst + 1; aliceSecond < aliceAngles.length; aliceSecond += 1) {
      for (let bobFirst = 0; bobFirst < bobAngles.length; bobFirst += 1) {
        for (let bobSecond = bobFirst + 1; bobSecond < bobAngles.length; bobSecond += 1) {
          const quartetPairs: [AnglePair, AnglePair, AnglePair, AnglePair] = [
            { alice: aliceAngles[aliceFirst], bob: bobAngles[bobFirst] },
            { alice: aliceAngles[aliceFirst], bob: bobAngles[bobSecond] },
            { alice: aliceAngles[aliceSecond], bob: bobAngles[bobFirst] },
            { alice: aliceAngles[aliceSecond], bob: bobAngles[bobSecond] },
          ];
          if (
            quartetPairs.some(
              (pair) => !correlationByPair.has(anglePairKey(pair)),
            )
          ) {
            continue;
          }

          let selectedSigns = CHSH_SIGN_PATTERNS[0];
          let theoreticalMagnitude = -1;
          for (const signs of CHSH_SIGN_PATTERNS) {
            const theoretical = quartetPairs.reduce(
              (sum, pair, index) =>
                sum +
                signs[index] *
                  Math.cos(
                    ((pair.alice - pair.bob) * Math.PI) / 180,
                  ),
              0,
            );
            if (Math.abs(theoretical) > theoreticalMagnitude) {
              selectedSigns = signs;
              theoreticalMagnitude = Math.abs(theoretical);
            }
          }

          configuredQuartets.push({
            theoreticalMagnitude,
            quartet: {
              aliceAngles: [
                aliceAngles[aliceFirst],
                aliceAngles[aliceSecond],
              ],
              bobAngles: [bobAngles[bobFirst], bobAngles[bobSecond]],
              signs: selectedSigns,
              samples: quartetPairs.map(
                (pair) =>
                  correlationByPair.get(anglePairKey(pair))?.samples ?? 0,
              ) as [number, number, number, number],
            },
          });
        }
      }
    }
  }

  const configured = configuredQuartets.sort(
    (left, right) => right.theoreticalMagnitude - left.theoreticalMagnitude,
  );
  const selectedQuartet = configured[0]?.quartet ?? null;
  const selectedCorrelations = selectedQuartet
    ? [
      correlationByPair.get(anglePairKey({
          alice: selectedQuartet.aliceAngles[0],
          bob: selectedQuartet.bobAngles[0],
      })),
      correlationByPair.get(anglePairKey({
          alice: selectedQuartet.aliceAngles[0],
          bob: selectedQuartet.bobAngles[1],
      })),
      correlationByPair.get(anglePairKey({
          alice: selectedQuartet.aliceAngles[1],
          bob: selectedQuartet.bobAngles[0],
      })),
      correlationByPair.get(anglePairKey({
          alice: selectedQuartet.aliceAngles[1],
          bob: selectedQuartet.bobAngles[1],
      })),
      ]
    : [];
  const hasAllSamples =
    !!selectedQuartet &&
    selectedCorrelations.length === 4 &&
    selectedCorrelations.every(
      (correlation) => correlation && correlation.samples > 0,
    );
  const hasVarianceSamples =
    hasAllSamples &&
    selectedCorrelations.every(
      (correlation) => correlation && correlation.samples > 1,
    );
  const chsh = selectedQuartet && hasAllSamples
    ? Math.abs(
        selectedCorrelations.reduce(
          (sum, correlation, index) =>
            sum +
            selectedQuartet.signs[index] * (correlation?.value ?? 0),
          0,
        ),
      )
    : null;
  const standardError =
    selectedQuartet && hasVarianceSamples
      ? Math.sqrt(
          selectedCorrelations.reduce((sum, correlation) => {
            if (!correlation) return sum;
            return (
              sum +
              (1 - correlation.value ** 2) / (correlation.samples - 1)
            );
          }, 0),
        )
      : null;
  const passed = chsh !== null && chsh > 2;
  return {
    chsh,
    standardError,
    bellSamples: bellRecords.length,
    quartetsConfigured: configured.length,
    correlations,
    bestQuartet: selectedQuartet,
    passed,
    message:
      chsh === null
        ? "Insufficient Bell-test measurements for a complete CHSH setting quartet."
        : passed
          ? "CHSH inequality violated: the measured S value is above the classical bound."
          : "No CHSH violation observed: the measured S value does not exceed the classical bound.",
  };
}

function PhotonGlyph({
  party,
  active,
  hovered,
  onHover,
}: {
  party: "alice" | "bob";
  active: ActivePair;
  hovered: boolean;
  onHover: (party: "alice" | "bob" | null) => void;
}) {
  const isAlice = party === "alice";
  const color = isAlice ? "#149bd7" : "#7868d9";
  const measured = isAlice ? active.aliceMeasured : active.phase === "measured";
  const angle =
    (isAlice ? active.aliceVisualAngle : active.bobVisualAngle) +
    (isAlice ? 1 : -1) * ((Date.now() - active.iteration) % 3600) * 0.045;
  const randomValue = isAlice ? active.aliceRandom : active.bobRandom;
  const className = isAlice
    ? `photon-flight photon-a ${measured ? "photon-paused" : ""}`
    : active.eveIntercepted
      ? `photon-flight photon-replacement ${active.phase === "replacement" ? "replacement-active" : ""} ${measured ? "photon-paused" : ""}`
      : `photon-flight photon-b ${measured ? "photon-paused" : ""}`;
  const origin = !isAlice && active.eveIntercepted ? 570 : 432;
  const haloDuration = `${1_200 * active.animationScale}ms`;

  if (!isAlice && active.eveIntercepted && active.phase === "traveling") {
    return (
      <g transform="translate(432 174)">
        <g
          className={`photon-flight photon-to-eve ${hovered ? "photon-hovered" : ""}`}
          style={{
            animationDuration: `${1_000 * active.animationScale}ms`,
          }}
          onMouseEnter={() => onHover(party)}
          onMouseLeave={() => onHover(null)}
          tabIndex={0}
          role="img"
          aria-label="Original photon B traveling to Eve"
        >
          <circle
            r="19"
            fill={color}
            opacity=".13"
            className="photon-halo"
            style={{ animationDuration: haloDuration }}
          />
          <circle r="8" fill={color} className="photon-core" />
          <text x="0" y="31" textAnchor="middle" className="photon-label">B</text>
        </g>
      </g>
    );
  }

  return (
    <g transform={`translate(${origin} 174)`}>
      <g
        className={`${className} ${hovered ? "photon-hovered" : ""}`}
        style={{
          animationDuration: `${
            (isAlice ? 1_100 : active.eveIntercepted ? 1_150 : 2_000) *
            active.animationScale
          }ms`,
        }}
        onMouseEnter={() => onHover(party)}
        onMouseLeave={() => onHover(null)}
        onFocus={() => onHover(party)}
        onBlur={() => onHover(null)}
        tabIndex={0}
        role="img"
        aria-label={`${isAlice ? "Photon A" : active.eveIntercepted ? "Eve's replacement photon B" : "Photon B"}, animated polarization visualization`}
      >
        <circle
          r="19"
          fill={color}
          opacity=".13"
          className="photon-halo"
          style={{ animationDuration: haloDuration }}
        />
        <circle r="8" fill={color} className="photon-core" />
        <text x="0" y="31" textAnchor="middle" className="photon-label">
          {isAlice ? "A" : "B"}
        </text>
        <title>
          {isAlice ? "Photon A" : "Photon B"} |{" "}
          {(((angle % 360) + 360) % 360).toFixed(1)}° visualization | iteration{" "}
          {active.iteration} | {measured ? "measured" : "in flight"} | r ={" "}
          {randomValue.toFixed(5)}
        </title>
      </g>
    </g>
  );
}

function AnalyzerDial({
  party,
  angle,
  onAngleChange,
  disabled,
}: {
  party: "alice" | "bob";
  angle: number;
  onAngleChange: (angle: number) => void;
  disabled: boolean;
}) {
  const title = party === "alice" ? "Alice" : "Bob";
  const setAngleFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - (bounds.left + bounds.width / 2);
    const y = event.clientY - (bounds.top + bounds.height / 2);
    const dialDegrees =
      (((Math.atan2(y, x) * 180) / Math.PI + 90) % 360 + 360) % 360;
    const snapped =
      Math.round((dialDegrees / 2) / ANALYZER_ANGLE_STEP) *
      ANALYZER_ANGLE_STEP;
    onAngleChange(normalizeAngle(snapped));
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let nextAngle: number;
    switch (event.key) {
      case "ArrowUp":
      case "ArrowRight":
        nextAngle = normalizeAngle(angle + ANALYZER_ANGLE_STEP);
        break;
      case "ArrowDown":
      case "ArrowLeft":
        nextAngle = normalizeAngle(angle - ANALYZER_ANGLE_STEP);
        break;
      case "Home":
        nextAngle = 0;
        break;
      case "End":
        nextAngle = ANALYZER_ANGLE_PERIOD - ANALYZER_ANGLE_STEP;
        break;
      default:
        return;
    }
    event.preventDefault();
    onAngleChange(nextAngle);
  };
  const tickMarks = Array.from({ length: ANALYZER_ANGLES.length }, (_, index) => {
    const degrees = index * ANALYZER_ANGLE_STEP;
    const radians = (degrees * 2 * Math.PI) / 180 - Math.PI / 2;
    const major = index % 2 === 0;
    const innerRadius = major ? 37 : 40;
    return {
      key: degrees,
      x1: 50 + Math.cos(radians) * innerRadius,
      y1: 50 + Math.sin(radians) * innerRadius,
      x2: 50 + Math.cos(radians) * 45,
      y2: 50 + Math.sin(radians) * 45,
      label:
        major
          ? {
              value: degrees,
              x: 50 + Math.cos(radians) * 31,
              y: 50 + Math.sin(radians) * 31 + 1.5,
            }
          : null,
    };
  });

  return (
    <div
      className={`analyzer-dial ${party}-dial${disabled ? " disabled" : ""}`}
      role="slider"
      aria-label={`${title} analyzer angle`}
      aria-valuemin={0}
      aria-valuemax={ANALYZER_ANGLE_PERIOD}
      aria-valuenow={angle}
      aria-valuetext={formatAngle(angle)}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      onPointerDown={(event) => {
        if (disabled) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setAngleFromPointer(event);
      }}
      onPointerMove={(event) => {
        if (!disabled && event.buttons === 1) setAngleFromPointer(event);
      }}
      onKeyDown={handleKeyDown}
    >
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle className="dial-face" cx="50" cy="50" r="48" />
        {tickMarks.map((tick) => (
          <g key={tick.key}>
            <line
              className={`dial-tick ${tick.label ? "major" : ""}`}
              x1={tick.x1}
              y1={tick.y1}
              x2={tick.x2}
              y2={tick.y2}
            />
            {tick.label && (
              <text className="dial-scale-label" x={tick.label.x} y={tick.label.y}>
                {tick.label.value}
              </text>
            )}
          </g>
        ))}
        <line
          className="dial-needle"
          x1="50"
          y1="50"
          x2="50"
          y2="23"
          transform={`rotate(${angle * 2} 50 50)`}
        />
        <circle className="dial-hub" cx="50" cy="50" r="3" />
        <circle className="dial-readout" cx="50" cy="58" r="10" />
        <text className="dial-angle-label" x="50" y="60">
          {angle}°
        </text>
      </svg>
    </div>
  );
}

function formatBits(bits: (0 | 1)[]) {
  return bits.length ? bits.join("") : "—";
}

function toHex(bits: (0 | 1)[]) {
  if (bits.length === 0) return "—";
  const binary = bits.join("").padStart(Math.ceil(bits.length / 4) * 4, "0");
  return `0x${(binary.match(/.{4}/g) ?? [])
    .map((nibble) => Number.parseInt(nibble, 2).toString(16))
    .join("")
    .toUpperCase()}`;
}

function measureReplacementPhoton(
  polarizationAngle: number,
  analyzerAngle: number,
  randomValue: number,
): 0 | 1 {
  const probabilityZero =
    Math.cos((polarizationAngle - analyzerAngle) / 2) ** 2;
  return (randomValue < probabilityZero ? 0 : 1) as 0 | 1;
}

export default function QKDSimulator() {
  const [aliceAngle, setAliceAngle] = useState(0);
  const [bobAngle, setBobAngle] = useState(0);
  const [bellAliceAngles, setBellAliceAngles] = useState(
    DEFAULT_BELL_ALICE_ANGLES,
  );
  const [bellBobAngles, setBellBobAngles] = useState(
    DEFAULT_BELL_BOB_ANGLES,
  );
  const [appliedBellSettings, setAppliedBellSettings] = useState(() =>
    angleSettingsKey(DEFAULT_BELL_ALICE_ANGLES, DEFAULT_BELL_BOB_ANGLES),
  );
  const [bellPairs, setBellPairs] = useState(() =>
    createAnglePairs(DEFAULT_BELL_ALICE_ANGLES, DEFAULT_BELL_BOB_ANGLES),
  );
  const [keyPairs, setKeyPairs] = useState(() =>
    ANALYZER_ANGLES.map((angle) => ({ alice: angle, bob: angle })),
  );
  const [candidatePairs, setCandidatePairs] = useState(() =>
    createAnglePairs(ANALYZER_ANGLES, ANALYZER_ANGLES),
  );
  const [newKeyAliceAngle, setNewKeyAliceAngle] = useState(0);
  const [newKeyBobAngle, setNewKeyBobAngle] = useState(0);
  const [newBellAliceAngle, setNewBellAliceAngle] = useState(
    ANALYZER_ANGLES[0],
  );
  const [newBellBobAngle, setNewBellBobAngle] = useState(
    ANALYZER_ANGLES[1],
  );
  const [setupNotice, setSetupNotice] = useState("");
  const [mode, setMode] = useState<EntanglementMode>("correlated");
  const [angleSelectionMode, setAngleSelectionMode] = useState<
    "manual" | "auto"
  >("manual");
  const [eveEnabled, setEveEnabled] = useState(false);
  const [iterationLimitValue, setIterationLimitValue] = useState("");
  const [results, setResults] = useState<MeasurementRecord[]>([]);
  const [comparisonRows, setComparisonRows] = useState<ComparisonRow[]>([]);
  const [activePair, setActivePair] = useState<ActivePair | null>(null);
  const [randomness, setRandomness] = useState<RandomnessDetails | null>(null);
  const [prngOutput, setPrngOutput] = useState("Awaiting first sample");
  const [isRunning, setIsRunning] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [isComparing, setIsComparing] = useState(false);
  const [security, setSecurity] = useState<SecurityResult | null>(null);
  const [status, setStatus] = useState("Ready");
  const [hoveredPhoton, setHoveredPhoton] = useState<"alice" | "bob" | null>(
    null,
  );
  const [elapsed, setElapsed] = useState(0);
  const [copyStatus, setCopyStatus] = useState("");
  const [isHelpOpen, setIsHelpOpen] = useState(false);

  const helpDialogRef = useRef<HTMLDialogElement>(null);
  const engineRef = useRef<RandomnessEngine | null>(null);
  const runningRef = useRef(false);
  const startingRef = useRef(false);
  const comparingRef = useRef(false);
  const requestIdRef = useRef(0);
  const iterationRef = useRef(0);
  const aliceAngleRef = useRef(aliceAngle);
  const bobAngleRef = useRef(bobAngle);
  const bellPairsRef = useRef(bellPairs);
  const keyPairsRef = useRef(keyPairs);
  const candidatePairsRef = useRef(candidatePairs);
  const modeRef = useRef(mode);
  const angleSelectionModeRef = useRef(angleSelectionMode);
  const eveRef = useRef(eveEnabled);
  const iterationLimitValueRef = useRef(iterationLimitValue);
  const activeRef = useRef<ActivePair | null>(null);
  const resultsRef = useRef<MeasurementRecord[]>([]);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const rowsEndRef = useRef<HTMLTableRowElement>(null);

  aliceAngleRef.current = aliceAngle;
  bobAngleRef.current = bobAngle;
  bellPairsRef.current = bellPairs;
  keyPairsRef.current = keyPairs;
  candidatePairsRef.current = candidatePairs;
  modeRef.current = mode;
  angleSelectionModeRef.current = angleSelectionMode;
  eveRef.current = eveEnabled;
  iterationLimitValueRef.current = iterationLimitValue;
  activeRef.current = activePair;
  resultsRef.current = results;

  useEffect(() => {
    if (!isHelpOpen) return;
    const root = document.documentElement;
    const body = document.body;
    const previousRootOverflow = root.style.overflow;
    const previousBodyOverflow = body.style.overflow;
    root.style.overflow = "hidden";
    body.style.overflow = "hidden";
    return () => {
      root.style.overflow = previousRootOverflow;
      body.style.overflow = previousBodyOverflow;
    };
  }, [isHelpOpen]);

  const schedule = useCallback((callback: () => void, delay: number) => {
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      callback();
    }, delay);
    timersRef.current.add(timer);
    return timer;
  }, []);

  const clearScheduled = useCallback(() => {
    timersRef.current.forEach((timer) => clearTimeout(timer));
    timersRef.current.clear();
  }, []);

  const configurationLocked =
    isRunning ||
    isStarting ||
    !!activePair ||
    results.length > 0 ||
    comparisonRows.length > 0 ||
    isComparing ||
    !!security;
  const iterationLimitValid = isValidIterationLimit(iterationLimitValue);
  const currentIterationTarget = iterationTarget(iterationLimitValue);
  const canContinue =
    iterationLimitValid && currentIterationTarget > results.length;
  const activePairEveEnabled = activePair?.eveIntercepted ?? eveEnabled;

  const toggleBellAngle = (party: "alice" | "bob", angle: number) => {
    const setter =
      party === "alice" ? setBellAliceAngles : setBellBobAngles;
    setter((current) =>
      current.includes(angle)
        ? current.filter((value) => value !== angle)
        : [...current, angle].sort((left, right) => left - right),
    );
    setSetupNotice("");
  };

  const generateBellPairs = () => {
    if (configurationLocked) return;
    if (bellAliceAngles.length < 2 || bellBobAngles.length < 2) {
      setSetupNotice(
        "Bell test cannot be performed without a minimum of two angles for Alice and Bob.",
      );
      return;
    }
    if (bellAliceAngles.length !== bellBobAngles.length) {
      setSetupNotice(
        "Select the same number of analyzer angles for Alice and Bob before generating Bell-test pairs.",
      );
      return;
    }
    if (haveSameAngleSet(bellAliceAngles, bellBobAngles)) {
      setSetupNotice(
        "Alice and Bob must select different angle sets; one shared angle is allowed.",
      );
      return;
    }

    const generatedPairs = createAnglePairs(bellAliceAngles, bellBobAngles);
    const keyPairKeys = new Set(keyPairs.map(anglePairKey));
    const skippedKeyPairs = generatedPairs.filter(
      (pair) =>
        normalizeAngle(pair.alice) === normalizeAngle(pair.bob) &&
        keyPairKeys.has(anglePairKey(pair)),
    );
    const skippedKeyPairKeys = new Set(skippedKeyPairs.map(anglePairKey));
    const conflicts = generatedPairs.filter((pair) =>
      keyPairKeys.has(anglePairKey(pair)) &&
      !skippedKeyPairKeys.has(anglePairKey(pair)),
    );
    if (conflicts.length) {
      setSetupNotice(
        `Cannot add Bell-test pairs already assigned to key generation: ${conflicts
          .slice(0, 3)
          .map((pair) => `(${formatAngle(pair.alice)}, ${formatAngle(pair.bob)})`)
          .join(", ")}${conflicts.length > 3 ? ", …" : ""}. Remove them from the key pool first.`,
      );
      return;
    }

    const generatedBellPairs = generatedPairs.filter(
      (pair) => !skippedKeyPairKeys.has(anglePairKey(pair)),
    );
    setBellPairs(generatedBellPairs);
    setCandidatePairs((current) => mergeAnglePairs(current, generatedPairs));
    setAppliedBellSettings(
      angleSettingsKey(bellAliceAngles, bellBobAngles),
    );
    const skippedNotice = skippedKeyPairs.length
      ? ` Skipped ${skippedKeyPairs.length} matching-angle pair${skippedKeyPairs.length === 1 ? "" : "s"} already assigned to key generation.`
      : "";
    setSetupNotice(
      `Generated ${generatedBellPairs.length} Bell-test angle combinations.${skippedNotice}`,
    );
  };

  const addBellPair = () => {
    if (configurationLocked) return;
    const pair = { alice: newBellAliceAngle, bob: newBellBobAngle };
    const pairKey = anglePairKey(pair);
    if (bellPairs.some((bellPair) => anglePairKey(bellPair) === pairKey)) {
      setSetupNotice(
        `(${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) is already in the Bell-test pool.`,
      );
      return;
    }
    if (keyPairs.some((keyPair) => anglePairKey(keyPair) === pairKey)) {
      setSetupNotice(
        `Cannot add (${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) to Bell testing because it is already assigned to key generation.`,
      );
      return;
    }
    setBellPairs((current) => mergeAnglePairs(current, [pair]));
    setCandidatePairs((current) => mergeAnglePairs(current, [pair]));
    setSetupNotice(
      `Added (${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) to Bell testing.`,
    );
  };

  const addKeyPair = () => {
    if (configurationLocked) return;
    const pair = { alice: newKeyAliceAngle, bob: newKeyBobAngle };
    if (
      bellPairs.some(
        (bellPair) => anglePairKey(bellPair) === anglePairKey(pair),
      )
    ) {
      setSetupNotice(
        `Cannot add (${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) to key generation because it is already assigned to the Bell-test pool.`,
      );
      return;
    }
    if (
      keyPairs.some(
        (keyPair) => anglePairKey(keyPair) === anglePairKey(pair),
      )
    ) {
      setSetupNotice(
        `(${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) is already in the key-generation pool.`,
      );
      return;
    }
    setKeyPairs((current) => mergeAnglePairs(current, [pair]));
    setCandidatePairs((current) => mergeAnglePairs(current, [pair]));
    setSetupNotice(
      `Added (${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) to key generation.`,
    );
  };

  const removeBellPair = (pair: AnglePair) => {
    if (configurationLocked) return;
    setBellPairs((current) =>
      current.filter(
        (candidate) => anglePairKey(candidate) !== anglePairKey(pair),
      ),
    );
    setSetupNotice(
      `(${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) moved to the discard pool.`,
    );
  };

  const removeKeyPair = (pair: AnglePair) => {
    if (configurationLocked) return;
    setKeyPairs((current) =>
      current.filter(
        (candidate) => anglePairKey(candidate) !== anglePairKey(pair),
      ),
    );
    setSetupNotice(
      `(${formatAngle(pair.alice)}, ${formatAngle(pair.bob)}) moved to the discard pool.`,
    );
  };

  const launchNextPair = useCallback(async () => {
    if (!runningRef.current) return;
    if (iterationRef.current >= ITERATION_LIMIT) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus("Transmission complete · 256 pairs");
      return;
    }
    const target = iterationTarget(iterationLimitValueRef.current);
    if (iterationRef.current >= target) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus(
        `Paused at iteration ${iterationRef.current} · raise or clear the target to continue`,
      );
      return;
    }

    const engine = engineRef.current;
    if (!engine) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus("Error · randomness engine unavailable");
      return;
    }

    const availablePairs = candidatePairsRef.current;
    if (availablePairs.length === 0) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus("Error · no angle combinations are configured");
      return;
    }
    const lockedMode = modeRef.current;
    const lockedEve = eveRef.current;
    const lockedAuto = angleSelectionModeRef.current === "auto";
    const anglePairs = [...bellPairsRef.current, ...keyPairsRef.current];
    const allowedAliceAngles = [
      ...new Set(
        anglePairs
          .map((pair) => normalizeAngle(pair.alice))
          .sort((left, right) => left - right),
      ),
    ];
    const allowedBobAngles = [
      ...new Set(
        anglePairs
          .map((pair) => normalizeAngle(pair.bob))
          .sort((left, right) => left - right),
      ),
    ];
    if (lockedAuto && (!allowedAliceAngles.length || !allowedBobAngles.length)) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus("Error · no angle settings are available for Auto mode");
      return;
    }
    let lockedAliceAngle = normalizeAngle(aliceAngleRef.current);
    let lockedBobAngle = normalizeAngle(bobAngleRef.current);
    try {
      const samples = await Promise.all(
        Array.from(
          { length: 5 + (lockedAuto ? 2 : 0) + (lockedEve ? 1 : 0) },
          () => engine.next(),
        ),
      );
      if (!runningRef.current) return;

      const readSample = (index: number) => {
        const value = samples[index];
        if (value === undefined) {
          throw new Error("A randomness sample is unavailable");
        }
        return value;
      };
      const randomAlice = readSample(0);
      const randomRelation = readSample(1);
      const randomBob = readSample(2);
      const randomAliceVisual = readSample(3);
      const randomBobVisual = readSample(4);
      let angleSelectionSamples: [number, number] | undefined;
      if (lockedAuto) {
        const aliceSelectionSample = readSample(5);
        const bobSelectionSample = readSample(6);
        lockedAliceAngle =
          allowedAliceAngles[
            Math.min(
              allowedAliceAngles.length - 1,
              Math.floor(aliceSelectionSample * allowedAliceAngles.length),
            )
          ];
        lockedBobAngle =
          allowedBobAngles[
            Math.min(
              allowedBobAngles.length - 1,
              Math.floor(bobSelectionSample * allowedBobAngles.length),
            )
          ];
        angleSelectionSamples = [
          aliceSelectionSample,
          bobSelectionSample,
        ];
        setAliceAngle(lockedAliceAngle);
        setBobAngle(lockedBobAngle);
        aliceAngleRef.current = lockedAliceAngle;
        bobAngleRef.current = lockedBobAngle;
      }

      const selectedPair = { alice: lockedAliceAngle, bob: lockedBobAngle };
      const selectedPool = bellPairsRef.current.some(
        (pair) => anglePairKey(pair) === anglePairKey(selectedPair),
      )
        ? "bell"
        : keyPairsRef.current.some(
              (pair) => anglePairKey(pair) === anglePairKey(selectedPair),
            )
          ? "key"
          : "discard";
      const outcomes = measureEntangledPairAtAngles(
        (lockedAliceAngle * Math.PI) / 180,
        (lockedBobAngle * Math.PI) / 180,
        lockedMode,
        randomAlice,
        randomRelation,
      );
      const iteration = iterationRef.current + 1;
      iterationRef.current = iteration;
      const eveRandom = lockedEve
        ? readSample(5 + (lockedAuto ? 2 : 0))
        : undefined;
      const eveAngle =
        eveRandom === undefined ? undefined : eveRandom * 2 * Math.PI;
      const bobRaw =
        eveAngle === undefined
          ? outcomes.bobRaw
          : measureReplacementPhoton(
              eveAngle,
              (lockedBobAngle * Math.PI) / 180,
              randomBob,
            );
      const pair: ActivePair = {
        iteration,
        aliceAngle: lockedAliceAngle,
        bobAngle: lockedBobAngle,
        pool: selectedPool,
        mode: lockedMode,
        eveIntercepted: lockedEve,
        aliceBit: outcomes.alice,
        bobRaw,
        bobCorrected: correctedBobBit(bobRaw, lockedMode),
        aliceRandom: randomAlice,
        relationRandom: randomRelation,
        bobRandom: randomBob,
        eveRandom,
        eveAngle,
        angleSelectionSamples,
        aliceVisualAngle: randomAliceVisual * 360,
        bobVisualAngle:
          (eveAngle ?? randomBobVisual * 2 * Math.PI) * (180 / Math.PI),
        animationScale: pairAnimationScale(target, lockedEve),
        phase: "traveling",
        aliceMeasured: false,
      };

      setPrngOutput(engine.currentOutput);
      setElapsed(0);
      setActivePair(pair);
      setStatus(`Pair ${iteration} in flight`);
    } catch (error) {
      runningRef.current = false;
      setIsRunning(false);
      setStatus(
        error instanceof Error
          ? `Error · ${error.message}`
          : "Error · unable to generate photon pair",
      );
    }
  }, []);

  useEffect(() => {
    if (!activePair) return;
    const iteration = activePair.iteration;
    const speed = activePair.animationScale;
    const aliceTimer = schedule(() => {
      const current = activeRef.current;
      if (!current || current.iteration !== iteration) return;
      setActivePair({ ...current, aliceMeasured: true });
      setStatus(`Alice measured pair ${iteration}`);
    }, 1_050 * speed);

    const bobDelay = (activePair.eveIntercepted ? 2_500 : 1_950) * speed;
    const interceptTimer = activePair.eveIntercepted
      ? schedule(() => {
          const current = activeRef.current;
          if (!current || current.iteration !== iteration) return;
          setActivePair({ ...current, phase: "intercepted" });
          setStatus(`Eve intercepted pair ${iteration} · original photon removed`);
          schedule(() => {
            const intercepted = activeRef.current;
            if (!intercepted || intercepted.iteration !== iteration) return;
            setActivePair({ ...intercepted, phase: "replacement" });
            setStatus(`Eve sent replacement photon · Bob measuring`);
          }, 350 * speed);
        }, 1_000 * speed)
      : undefined;

    const bobTimer = schedule(() => {
      const current = activeRef.current;
      if (!current || current.iteration !== iteration) return;
      setActivePair({ ...current, phase: "measured" });
      setStatus(`Bob measured pair ${iteration}`);
      schedule(() => {
        const measured = activeRef.current;
        if (!measured || measured.iteration !== iteration) return;
        const record: MeasurementRecord = {
          iteration,
          aliceAngle: measured.aliceAngle,
          bobAngle: measured.bobAngle,
          pool: measured.pool,
          mode: measured.mode,
          aliceBit: measured.aliceBit,
          bobRaw: measured.bobRaw,
          bobCorrected: measured.bobCorrected,
          eveIntercepted: measured.eveIntercepted,
          ...(measured.eveAngle === undefined
            ? {}
            : { eveAngle: (measured.eveAngle * 180) / Math.PI }),
          randomValues: {
            alice: measured.aliceRandom,
            relation: measured.relationRandom,
            ...(measured.angleSelectionSamples === undefined
              ? {}
              : { angleSelection: measured.angleSelectionSamples }),
            ...(measured.eveAngle === undefined
              ? {}
              : { evePolarization: measured.eveRandom }),
            bobMeasurement: measured.bobRandom,
            visuals: [measured.aliceVisualAngle, measured.bobVisualAngle],
          },
          completed: true,
        };
        resultsRef.current = [...resultsRef.current, record];
        setResults(resultsRef.current);
        setActivePair(null);
        if (runningRef.current) {
          if (resultsRef.current.length >= ITERATION_LIMIT) {
            setStatus(`Pair ${iteration} stored · completing transmission`);
            schedule(() => {
              if (!runningRef.current) return;
              runningRef.current = false;
              setIsRunning(false);
              setStatus("Transmission complete · 256 pairs");
            }, 240 * speed);
          } else if (
            resultsRef.current.length >=
            iterationTarget(iterationLimitValueRef.current)
          ) {
            setStatus(`Pair ${iteration} stored · pausing at target`);
            schedule(() => {
              if (!runningRef.current) return;
              runningRef.current = false;
              setIsRunning(false);
              setStatus(
                `Paused at iteration ${resultsRef.current.length} · raise or clear the target to continue, or compare results`,
              );
            }, 240 * speed);
          } else {
            setStatus(`Pair ${iteration} stored · preparing next pair`);
            schedule(() => void launchNextPair(), 240 * speed);
          }
        } else {
          setStatus(`Stopped · ${resultsRef.current.length} complete pairs stored`);
        }
      }, 320 * speed);
    }, bobDelay);

    return () => {
      clearTimeout(aliceTimer);
      clearTimeout(bobTimer);
      if (interceptTimer) clearTimeout(interceptTimer);
      timersRef.current.delete(aliceTimer);
      timersRef.current.delete(bobTimer);
      if (interceptTimer) timersRef.current.delete(interceptTimer);
    };
  }, [activePair?.iteration, activePair?.eveIntercepted, launchNextPair, schedule]);

  useEffect(() => {
    if (!activePair) return;
    const timer = window.setInterval(() => setElapsed((value) => value + 100), 100);
    return () => window.clearInterval(timer);
  }, [activePair?.iteration]);

  useEffect(() => {
    if (comparisonRows.length) {
      rowsEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [comparisonRows.length]);

  useEffect(
    () => () => {
      clearScheduled();
    },
    [clearScheduled],
  );

  const start = async () => {
    if (
      runningRef.current ||
      startingRef.current ||
      activeRef.current ||
      iterationRef.current >= ITERATION_LIMIT ||
      comparisonRows.length > 0 ||
      security
    ) {
      return;
    }

    if (!isValidIterationLimit(iterationLimitValue)) {
      const message = "Iteration target must be a whole number from 1 to 256.";
      setStatus(message);
      return;
    }
    const target = iterationTarget(iterationLimitValue);
    if (target <= results.length) {
      setStatus(
        `Raise the iteration target above ${results.length}, or clear it, before continuing.`,
      );
      return;
    }

    if (bellAliceAngles.length < 2 || bellBobAngles.length < 2) {
      const message =
        "Bell test cannot be performed without a minimum of two angles for Alice and Bob.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }
    if (bellAliceAngles.length !== bellBobAngles.length) {
      const message =
        "Select the same number of analyzer angles for Alice and Bob before starting the Bell test.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }
    if (haveSameAngleSet(bellAliceAngles, bellBobAngles)) {
      const message =
        "Alice and Bob must select different angle sets; one shared angle is allowed.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }
    if (
      appliedBellSettings !==
      angleSettingsKey(bellAliceAngles, bellBobAngles)
    ) {
      const message =
        "Generate the Bell-test combinations after changing the selected angles.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }
    if (!hasCompleteChshQuartet(bellPairs)) {
      const message =
        "Bell test requires a complete 2×2 set of analyzer-angle combinations. Restore or generate the missing pairs.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }
    if (candidatePairs.length === 0) {
      const message =
        "Add at least one key-generation or Bell-test angle combination before starting.";
      setSetupNotice(message);
      setStatus(message);
      return;
    }

    setSetupNotice("");
    if (engineRef.current) {
      runningRef.current = true;
      setIsRunning(true);
      setStatus(`Transmission resumed · continuing after pair ${results.length}`);
      void launchNextPair();
      return;
    }

    startingRef.current = true;
    setIsStarting(true);
    setStatus("Initializing environmental randomness…");
    const requestId = ++requestIdRef.current;
    try {
      const engine = await initializeRandomness();
      if (requestId !== requestIdRef.current) return;
      engineRef.current = engine;
      setRandomness(engine.details);
      setPrngOutput("Awaiting first sample");
      startingRef.current = false;
      setIsStarting(false);
      runningRef.current = true;
      setIsRunning(true);
      setStatus("Transmission running");
      void launchNextPair();
    } catch (error) {
      startingRef.current = false;
      setIsStarting(false);
      setStatus(
        error instanceof Error
          ? `Error · ${error.message}`
          : "Error · randomness initialization failed",
      );
    }
  };

  const stop = () => {
    if (startingRef.current) {
      requestIdRef.current += 1;
      startingRef.current = false;
      setIsStarting(false);
      setStatus("Stopped · initialization cancelled");
      return;
    }
    runningRef.current = false;
    setIsRunning(false);
    setStatus(activeRef.current ? "Stopping · current pair will finish" : "Stopped");
  };

  const reset = () => {
    requestIdRef.current += 1;
    runningRef.current = false;
    startingRef.current = false;
    comparingRef.current = false;
    iterationRef.current = 0;
    resultsRef.current = [];
    clearScheduled();
    setIsRunning(false);
    setIsStarting(false);
    setIsComparing(false);
    setResults([]);
    setComparisonRows([]);
    setSecurity(null);
    setActivePair(null);
    setRandomness(null);
    setPrngOutput("Awaiting first sample");
    setStatus("Ready");
    setSetupNotice("");
    setCopyStatus("");
    engineRef.current = null;
  };

  const compare = async () => {
    if (
      comparingRef.current ||
      isRunning ||
      isStarting ||
      activePair ||
      results.length === 0 ||
      comparisonRows.length > 0 ||
      isComparing
    ) {
      return;
    }
    comparingRef.current = true;
    setIsComparing(true);
    setStatus("Comparing stored measurements…");
    setSecurity(null);
    setComparisonRows([]);

    const compared: ComparisonRow[] = [];
    for (const result of results) {
      if (!comparingRef.current) return;
      compared.push({
        ...result,
        status: result.pool,
      });
      setComparisonRows([...compared]);
      await new Promise<void>((resolve) => schedule(resolve, 55));
    }

    comparingRef.current = false;
    setIsComparing(false);
    setStatus(
      `Comparison complete · ${compared.filter((row) => row.status === "key").length} key measurements · ${compared.filter((row) => row.status === "bell").length} Bell-test measurements`,
    );
  };

  const checkSecurity = () => {
    if (security || isComparing || comparingRef.current || comparisonRows.length === 0) {
      return;
    }
    const result = calculateChshResult(results, bellPairs);
    setSecurity(result);
    setStatus(
      result.passed
        ? `CHSH Bell test passed · S = ${result.chsh?.toFixed(3)}`
        : result.chsh === null
          ? "CHSH Bell test unavailable · insufficient measurements"
          : `CHSH Bell test failed · S = ${result.chsh.toFixed(3)}`,
    );
  };

  const siftedRows = comparisonRows.filter((row) => row.status === "key");
  const bellTestRows = comparisonRows.filter((row) => row.status === "bell");
  const discardedPairs = candidatePairs.filter(
    (pair) =>
      !bellPairs.some(
        (bellPair) => anglePairKey(bellPair) === anglePairKey(pair),
      ) &&
      !keyPairs.some(
        (keyPair) => anglePairKey(keyPair) === anglePairKey(pair),
      ),
  );
  const remainingRows =
    security?.passed
      ? siftedRows
      : [];
  const aliceKey = remainingRows.map((row) => row.aliceBit);
  const bobKey = remainingRows.map((row) => row.bobCorrected);
  const finalBits = formatBits(aliceKey);
  const keysMatch = security?.passed === true && aliceKey.join("") === bobKey.join("");
  const comparisonComplete =
    !isComparing &&
    results.length > 0 &&
    comparisonRows.length === results.length;
  const progressTarget = iterationLimitValid
    ? currentIterationTarget
    : ITERATION_LIMIT;
  const progress = Math.min(100, (results.length / progressTarget) * 100);
  const isFinishingStop = !!activePair && !isRunning && !isStarting;
  const iterationComplete = results.length >= ITERATION_LIMIT;
  const isRunButtonStopping = isRunning || isStarting;
  const runButtonLabel = isRunButtonStopping
    ? "STOP"
    : isFinishingStop
      ? "FINISHING…"
      : iterationComplete
        ? "COMPLETE"
        : results.length > 0
          ? "CONTINUE"
          : "START";
  const runButtonDisabled =
    isFinishingStop ||
    isComparing ||
    comparisonRows.length > 0 ||
    !!security ||
    (!isRunButtonStopping &&
      (iterationComplete ||
        !iterationLimitValid ||
        (results.length > 0 && !canContinue)));
  const currentAngle = (party: "alice" | "bob") => {
    if (!activePair) return "—";
    const base =
      party === "alice"
        ? activePair.aliceVisualAngle
        : activePair.bobVisualAngle;
    const rotation = normalizeVisualizationAngle(
      base + elapsed * (party === "alice" ? 0.045 : -0.045),
    );
    return `${rotation.toFixed(1)}°`;
  };
  const currentRandom = (party: "alice" | "bob") => {
    if (!activePair) return "—";
    return (party === "alice" ? activePair.aliceRandom : activePair.bobRandom).toFixed(6);
  };
  const copyKey = async () => {
    if (!security?.passed || !aliceKey.length) return;
    try {
      await navigator.clipboard.writeText(aliceKey.join(""));
      setCopyStatus("Copied to clipboard.");
    } catch {
      setCopyStatus("Clipboard access was denied by the browser.");
    }
    schedule(() => setCopyStatus(""), 2_500);
  };

  return (
    <main className="lab-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Entanglement Lab home">
          <span className="brand-mark" aria-hidden="true"><i /><i /><b /></span>
          <span>
            <strong>E91</strong>
            <small>QUANTUM KEY DISTRIBUTION</small>
          </span>
        </a>
        <div className="topbar-right">
          <span className="version-tag">v1.20</span>
          <button
            className="info-button"
            type="button"
            aria-label="How to operate the simulator"
            aria-haspopup="dialog"
            aria-controls="simulator-help-dialog"
            onClick={() => {
              const dialog = helpDialogRef.current;
              if (dialog && !dialog.open) {
                dialog.showModal();
                setIsHelpOpen(true);
              }
            }}
          >
            i
          </button>
        </div>
      </header>

      <dialog
        ref={helpDialogRef}
        className="help-dialog"
        id="simulator-help-dialog"
        aria-labelledby="simulator-help-title"
        aria-modal="true"
        onClose={() => setIsHelpOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            event.currentTarget.close();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.currentTarget.close();
          }
        }}
      >
        <div className="help-dialog-header">
          <div>
            <span className="section-index">SIMULATOR GUIDE</span>
            <h2 id="simulator-help-title">How to operate the simulator</h2>
            <p>Follow these steps to run and review an E91 simulation.</p>
          </div>
          <form method="dialog">
            <button
              className="help-dialog-close"
              type="submit"
              aria-label="Close simulator guide"
              autoFocus
            >
              ×
            </button>
          </form>
        </div>
        <ol className="help-step-list">
          <li>Select at least two Bell-test angles for Alice and Bob, using the same number for each, then generate the Bell-test pairs. Matching-angle pairs already in the key pool are skipped.</li>
          <li>Review both pair pools and add or remove pairs as needed; combinations in neither pool are discarded.</li>
          <li>Choose the pair correlation and Manual or Auto angle selection; in Manual mode, set angles with the polarizer dials.</li>
          <li>Toggle Eve interception during a run to apply it to subsequent pairs and simulate partial eavesdropping; optionally set a target from 1 to 256 (blank uses the 256-pair limit).</li>
          <li>Press Start to transmit; the same button becomes Stop while the simulation is running.</li>
          <li>When a target is reached, raise or clear it and press Continue to resume, or compare the collected results.</li>
          <li>Press Compare to assign each measured pair to the Bell-test, key-generation, or discard pool.</li>
          <li>Run the CHSH Bell test to check the Bell-test measurements and determine whether key generation is unlocked.</li>
          <li>Review the final key if unlocked, or press Reset to clear the current simulation.</li>
          <li>Randomness is seeded with timing samples and weather readings from five generated locations via the Weather API; if weather is unavailable, the simulator uses a browser cryptographic seed instead.</li>
        </ol>
      </dialog>

      <section className="intro-row">
        <div>
          <div className="eyebrow">ARTUR EKERT · 1991</div>
          <h1>Quantum Key Distribution <em>Simulator</em></h1>
          <p>Choose Bell-test and key-generation angle pools before transmitting entangled photon pairs.</p>
        </div>
        <div className="mode-control mode-control-groups">
          <div className="mode-control-group">
            <div className="micro-label">PAIR CORRELATION</div>
            <div className="segmented-control" role="group" aria-label="Entanglement mode">
              <button type="button" className={mode === "correlated" ? "selected" : ""} onClick={() => setMode("correlated")} disabled={configurationLocked}>
                <span className="mode-symbol">↗↗</span> CORRELATED
              </button>
              <button type="button" className={mode === "anticorrelated" ? "selected" : ""} onClick={() => setMode("anticorrelated")} disabled={configurationLocked}>
                <span className="mode-symbol">↗↙</span> ANTICORRELATED
              </button>
            </div>
          </div>
          <div className="mode-control-group">
            <div className="micro-label">POLARIZER ANGLES</div>
            <div className="segmented-control angle-selection-control" role="group" aria-label="Polarizer angle selection mode">
              <button
                type="button"
                className={angleSelectionMode === "manual" ? "selected" : ""}
                onClick={() => setAngleSelectionMode("manual")}
                disabled={configurationLocked}
              >
                <svg className="mode-symbol mode-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle cx="8" cy="5" r="2.5" fill="currentColor" />
                  <path d="M3 14c.4-2.7 2.2-4.2 5-4.2s4.6 1.5 5 4.2" fill="currentColor" />
                </svg>
                MANUAL
              </button>
              <button
                type="button"
                className={angleSelectionMode === "auto" ? "selected" : ""}
                onClick={() => setAngleSelectionMode("auto")}
                disabled={configurationLocked}
              >
                <svg className="mode-symbol mode-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <rect x="2.5" y="5.5" width="11" height="8" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M8 2.5v3" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
                  <circle cx="8" cy="2.5" r=".8" fill="currentColor" />
                  <circle cx="5.5" cy="9" r=".8" fill="currentColor" />
                  <circle cx="10.5" cy="9" r=".8" fill="currentColor" />
                  <path d="M5.5 11.5h5" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
                </svg>
                AUTO
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="instrument-panel angle-pools-panel" aria-labelledby="angle-pools-title">
        <div className="panel-heading">
          <div>
            <span className="section-index">01 / EXPERIMENT CONFIGURATION</span>
            <h2 id="angle-pools-title">Measurement angle pools</h2>
          </div>
          <span className="pool-lock-note">
            {configurationLocked ? "LOCKED FOR CURRENT RUN" : "SET BEFORE START"}
          </span>
        </div>
        <p className="pool-intro">
          Bell-test and key-generation pairs are separate. Any generated pair in neither pool is measured as discard.
          Analyzer settings are unique modulo 180°, so each physical orientation appears once.
        </p>
        <section className="bell-angle-settings" aria-labelledby="bell-angle-settings-title">
          <div className="pool-card-heading">
            <div>
              <span className="section-index">BELL TEST SETTINGS</span>
              <h3 id="bell-angle-settings-title">Choose Alice and Bob angles</h3>
            </div>
          </div>
          <p className="pool-help">
            Select at least two settings for each party, with equal counts. Every Alice × Bob combination is generated.
          </p>
          <div className="pool-angle-editors">
            {([
              ["alice", "Alice", bellAliceAngles],
              ["bob", "Bob", bellBobAngles],
            ] as const).map(([party, label, selectedAngles]) => (
              <fieldset className="angle-choice-group" key={party}>
                <legend>{label} angles · {selectedAngles.length} selected</legend>
                <div className="angle-choice-list">
                  {ANALYZER_ANGLES.map((angle) => (
                    <button
                      key={angle}
                      type="button"
                      className={`angle-chip ${selectedAngles.includes(angle) ? "selected" : ""}`}
                      aria-pressed={selectedAngles.includes(angle)}
                      disabled={configurationLocked}
                      onClick={() => toggleBellAngle(party, angle)}
                    >
                      {formatAngle(angle)}
                    </button>
                  ))}
                </div>
              </fieldset>
            ))}
          </div>
        </section>
        <button
          className="action-button pool-generate-button"
          type="button"
          onClick={generateBellPairs}
          disabled={configurationLocked}
        >
          GENERATE BELL-TEST PAIRS
        </button>
        <div className="angle-pool-panels">
          <section className="angle-pool-card key-pool-card" aria-labelledby="key-pool-title">
            <div className="pool-card-heading">
              <div>
                <span className="section-index">KEY GENERATION</span>
                <h3 id="key-pool-title">Key angle combinations</h3>
              </div>
              <span className="pool-count">{keyPairs.length} PAIRS</span>
            </div>
            <p className="pool-help">
              The default pool pairs matching settings (0°,0°), (22.5°,22.5°), (45°,45°), and so on. Add or remove pairs as needed.
            </p>
            <div className="angle-pair-editor">
              <label>
                ALICE
                <select
                  aria-label="Alice angle for a key pair"
                  value={newKeyAliceAngle}
                  disabled={configurationLocked}
                  onChange={(event) => setNewKeyAliceAngle(Number(event.target.value))}
                >
                  {ANALYZER_ANGLES.map((angle) => (
                    <option key={angle} value={angle}>{formatAngle(angle)}</option>
                  ))}
                </select>
              </label>
              <label>
                BOB
                <select
                  aria-label="Bob angle for a key pair"
                  value={newKeyBobAngle}
                  disabled={configurationLocked}
                  onChange={(event) => setNewKeyBobAngle(Number(event.target.value))}
                >
                  {ANALYZER_ANGLES.map((angle) => (
                    <option key={angle} value={angle}>{formatAngle(angle)}</option>
                  ))}
                </select>
              </label>
              <button
                className="action-button"
                type="button"
                onClick={addKeyPair}
                disabled={configurationLocked}
              >
                ADD KEY PAIR
              </button>
            </div>
            <div className="pool-pair-list" aria-label="Key-generation angle pairs">
              {keyPairs.length ? keyPairs.map((pair) => (
                <div className="pool-pair-row" key={anglePairKey(pair)}>
                  <span><b>A</b> {formatAngle(pair.alice)} <i>×</i> <b>B</b> {formatAngle(pair.bob)}</span>
                  <button
                    type="button"
                    aria-label={`Remove key-generation pair Alice ${formatAngle(pair.alice)}, Bob ${formatAngle(pair.bob)}`}
                    disabled={configurationLocked}
                    onClick={() => removeKeyPair(pair)}
                  >
                    REMOVE
                  </button>
                </div>
              )) : <p className="pool-empty">No key-generation pairs; only Bell-test results will be collected.</p>}
            </div>
          </section>

          <section className="angle-pool-card bell-pool-card" aria-labelledby="bell-pool-title">
            <div className="pool-card-heading">
              <div>
                <span className="section-index">BELL TEST</span>
                <h3 id="bell-pool-title">Bell-test angle pairs</h3>
              </div>
              <span className="pool-count">{bellPairs.length} PAIRS</span>
            </div>
            <p className="pool-help">
              Generated from the selected Alice and Bob settings. Matching-angle pairs already in the key pool are skipped; add or remove pairs as needed.
            </p>
            <div className="angle-pair-editor" role="group" aria-label="Add a Bell-test angle pair">
              <label>
                ALICE
                <select
                  aria-label="Alice angle for a Bell-test pair"
                  value={newBellAliceAngle}
                  disabled={configurationLocked}
                  onChange={(event) => setNewBellAliceAngle(Number(event.target.value))}
                >
                  {ANALYZER_ANGLES.map((angle) => (
                    <option key={angle} value={angle}>{formatAngle(angle)}</option>
                  ))}
                </select>
              </label>
              <label>
                BOB
                <select
                  aria-label="Bob angle for a Bell-test pair"
                  value={newBellBobAngle}
                  disabled={configurationLocked}
                  onChange={(event) => setNewBellBobAngle(Number(event.target.value))}
                >
                  {ANALYZER_ANGLES.map((angle) => (
                    <option key={angle} value={angle}>{formatAngle(angle)}</option>
                  ))}
                </select>
              </label>
              <button
                className="action-button"
                type="button"
                onClick={addBellPair}
                disabled={configurationLocked}
              >
                ADD BELL PAIR
              </button>
            </div>
            <div className="pool-pair-list" aria-label="Bell-test angle pairs">
              {bellPairs.length ? bellPairs.map((pair) => (
                <div className="pool-pair-row" key={anglePairKey(pair)}>
                  <span><b>A</b> {formatAngle(pair.alice)} <i>×</i> <b>B</b> {formatAngle(pair.bob)}</span>
                  <button
                    type="button"
                    aria-label={`Remove Bell-test pair Alice ${formatAngle(pair.alice)}, Bob ${formatAngle(pair.bob)}`}
                    disabled={configurationLocked}
                    onClick={() => removeBellPair(pair)}
                  >
                    REMOVE
                  </button>
                </div>
              )) : <p className="pool-empty">No Bell-test pairs. Add or generate pairs before starting.</p>}
            </div>
          </section>
        </div>
        <details className="discard-pool" aria-labelledby="discard-pool-title">
          <summary className="pool-card-heading discard-pool-summary">
            <div>
              <span className="section-index">DISCARD</span>
              <h3 id="discard-pool-title">Unassigned combinations</h3>
            </div>
            <span className="pool-count">{discardedPairs.length} PAIRS</span>
          </summary>
          {discardedPairs.length ? (
            <div className="discard-pair-list">
              {discardedPairs.map((pair) => (
                <span key={anglePairKey(pair)}>
                  A {formatAngle(pair.alice)} × B {formatAngle(pair.bob)}
                </span>
              ))}
            </div>
          ) : <p className="pool-empty">No generated combinations are currently assigned to discard.</p>}
        </details>
        <p className="pool-notice" role="status" aria-live="polite">
          {setupNotice || "A pair cannot belong to both Bell-test and key-generation pools."}
        </p>
      </section>

      <section className="instrument-panel">
        <div className="panel-heading">
          <div>
            <span className="section-index">02 / TRANSMISSION</span>
            <h2>Optical bench</h2>
          </div>
          <div className="bench-legend">
            <span><i className="legend-dot alice-dot" /> PHOTON A</span>
            <span><i className="legend-dot bob-dot" /> PHOTON B</span>
            <span className="bench-coordinates">BENCH AXIS · 2D</span>
          </div>
        </div>

        <div className="optical-stage">
          <div className="spin-monitor" aria-label="Live photon spin monitor">
            <div className="spin-monitor-title"><span /> LIVE PHOTON SPIN · VISUAL ONLY</div>
            <div className="spin-monitor-readings">
              <div className="spin-reading alice-reading">
                <span className="spin-axis" style={{ transform: `rotate(${activePair ? currentAngle("alice") : "0deg"})` }}><i /><b /></span>
                <span><small>PHOTON A · SPIN</small><strong>{activePair ? currentAngle("alice") : "READY"}</strong></span>
                <em>{activePair?.aliceMeasured ? "MEASURED" : activePair ? "IN TRANSIT" : "AWAITING PAIR"}</em>
              </div>
              <div className="spin-reading bob-reading">
                <span className="spin-axis" style={{ transform: `rotate(${activePair ? currentAngle("bob") : "45deg"})` }}><i /><b /></span>
                <span><small>PHOTON B · SPIN</small><strong>{activePair ? currentAngle("bob") : "READY"}</strong></span>
                <em>{activePair ? activePair.phase === "measured" ? "MEASURED" : activePair.phase === "intercepted" ? "INTERCEPTED" : "IN TRANSIT" : "AWAITING PAIR"}</em>
              </div>
            </div>
          </div>
          <div className="optical-diagram">
            <svg
              className="optical-svg"
              viewBox="0 0 1000 340"
              role="img"
              aria-label="Entanglement experiment: Alice, photon source, Eve interception point, Bob analyzer"
            >
            <defs>
              <linearGradient id="alicePath" x1="1" x2="0">
                <stop offset="0" stopColor="#199ed8" stopOpacity=".8" />
                <stop offset="1" stopColor="#199ed8" stopOpacity=".14" />
              </linearGradient>
              <linearGradient id="bobPath" x1="0" x2="1">
                <stop offset="0" stopColor="#7566d5" stopOpacity=".75" />
                <stop offset="1" stopColor="#7566d5" stopOpacity=".12" />
              </linearGradient>
            </defs>
            <path d="M 75 174 H 250 M 250 174 H 432" className="optical-rail alice-rail" />
            <path d="M 432 174 H 570 M 570 174 H 710 M 710 174 H 925" className="optical-rail bob-rail" />
            <path d="M 250 174 V 100 H 314 M 710 174 V 100 H 776" className="branch-rail" />
            <path d="M 250 174 V 248 H 314 M 710 174 V 248 H 776" className="branch-rail" />

            <rect x="212" y="136" width="76" height="76" rx="9" className="analyzer-housing alice-housing" />
            <foreignObject x="215" y="139" width="70" height="70">
              <AnalyzerDial
                party="alice"
                angle={aliceAngle}
                onAngleChange={setAliceAngle}
                disabled={
                  angleSelectionMode === "auto" || isComparing || !!security
                }
              />
            </foreignObject>
            <text x="250" y="230" textAnchor="middle" className="basis-label-svg">{formatAngle(aliceAngle)}</text>
            <text x="250" y="278" textAnchor="middle" className="apparatus-label">PBS</text>
            <text x="250" y="295" textAnchor="middle" className="apparatus-caption">BEAM SPLITTER</text>
            <circle cx="314" cy="100" r="13" className={`detector detector-a0 ${activePair?.aliceMeasured && activePair.aliceBit === 0 ? "activated" : ""}`} />
            <circle cx="314" cy="248" r="13" className={`detector detector-a1 ${activePair?.aliceMeasured && activePair.aliceBit === 1 ? "activated" : ""}`} />
            <text x="314" y="78" textAnchor="middle" className="detector-label">D₀</text>
            <text x="314" y="277" textAnchor="middle" className="detector-label">D₁</text>

            <rect x="672" y="136" width="76" height="76" rx="9" className="analyzer-housing bob-housing" />
            <foreignObject x="675" y="139" width="70" height="70">
              <AnalyzerDial
                party="bob"
                angle={bobAngle}
                onAngleChange={setBobAngle}
                disabled={
                  angleSelectionMode === "auto" || isComparing || !!security
                }
              />
            </foreignObject>
            <text x="710" y="230" textAnchor="middle" className="basis-label-svg">{formatAngle(bobAngle)}</text>
            <text x="710" y="278" textAnchor="middle" className="apparatus-label">ANALYZER</text>
            <text x="710" y="295" textAnchor="middle" className="apparatus-caption">POLARIZATION</text>
            <circle cx="776" cy="100" r="13" className={`detector detector-b0 ${activePair?.phase === "measured" && activePair.bobRaw === 0 ? "activated" : ""}`} />
            <circle cx="776" cy="248" r="13" className={`detector detector-b1 ${activePair?.phase === "measured" && activePair.bobRaw === 1 ? "activated" : ""}`} />
            <text x="776" y="78" textAnchor="middle" className="detector-label">D₀</text>
            <text x="776" y="277" textAnchor="middle" className="detector-label">D₁</text>

            <g className={`eve-unit ${activePairEveEnabled ? "eve-on" : ""} ${activePair?.phase === "intercepted" ? "eve-capturing" : ""} ${activePair?.phase === "replacement" ? "eve-sending" : ""}`}>
              <circle cx="570" cy="174" r="25" className="eve-ring" />
              <circle
                cx="570"
                cy="174"
                r="15"
                className="eve-core"
                style={
                  activePair
                    ? {
                        animationDuration: `${
                          500 * activePair.animationScale
                        }ms`,
                      }
                    : undefined
                }
              />
              <path d="M 563 174 H 577 M 570 167 V 181" className="eve-cross" />
              <text x="570" y="224" textAnchor="middle" className="apparatus-label">EVE</text>
              <text x="570" y="239" textAnchor="middle" className="apparatus-caption">{activePairEveEnabled ? "INTERCEPT / RESEND" : "SECURE CHANNEL"}</text>
            </g>

            <g className="source-unit">
              <circle cx="432" cy="174" r="34" className="source-ring" />
              <circle cx="432" cy="174" r="21" className="source-core" />
              <path d="M 422 174 C 427 163 437 185 442 174" className="source-wave" />
              <text x="432" y="238" textAnchor="middle" className="source-label">ENTANGLED SOURCE</text>
              <text x="432" y="255" textAnchor="middle" className="apparatus-caption">BELL-PAIR EMITTER</text>
            </g>

            <g className="endpoint alice-endpoint">
              <rect x="48" y="143" width="74" height="62" rx="8" />
              <text x="85" y="169" textAnchor="middle">A</text>
              <text x="85" y="188" textAnchor="middle">ALICE</text>
            </g>
            <g className="endpoint bob-endpoint">
              <rect x="878" y="143" width="74" height="62" rx="8" />
              <text x="915" y="169" textAnchor="middle">B</text>
              <text x="915" y="188" textAnchor="middle">BOB</text>
            </g>

            {activePair && (
              <>
                <PhotonGlyph party="alice" active={activePair} hovered={hoveredPhoton === "alice"} onHover={setHoveredPhoton} />
                {activePair.phase !== "intercepted" && (
                  <PhotonGlyph party="bob" active={activePair} hovered={hoveredPhoton === "bob"} onHover={setHoveredPhoton} />
                )}
              </>
            )}
            </svg>
            <div className="mobile-bench-labels" aria-hidden="true">
              <span className="mobile-bench-label mobile-alice-name">ALICE</span>
              <span className="mobile-bench-label mobile-alice-angle">{formatAngle(aliceAngle)}</span>
              <span className="mobile-bench-label mobile-alice-apparatus">PBS</span>
              <span className="mobile-bench-label mobile-alice-caption">BEAM SPLITTER</span>
              <span className="mobile-bench-label mobile-source-name">ENTANGLED SOURCE</span>
              <span className="mobile-bench-label mobile-source-caption">BELL-PAIR EMITTER</span>
              <span className="mobile-bench-label mobile-eve-name">EVE</span>
              <span className="mobile-bench-label mobile-eve-caption">
                {activePairEveEnabled ? "INTERCEPT / RESEND" : "SECURE CHANNEL"}
              </span>
              <span className="mobile-bench-label mobile-bob-angle">{formatAngle(bobAngle)}</span>
              <span className="mobile-bench-label mobile-bob-apparatus">ANALYZER</span>
              <span className="mobile-bench-label mobile-bob-caption">POLARIZATION</span>
              <span className="mobile-bench-label mobile-bob-name">BOB</span>
            </div>
          </div>
          <div className="stage-foot">
            <span>INDEPENDENT ARRIVALS</span>
            <span>
              {activePair
                ? `PAIR ${String(activePair.iteration).padStart(3, "0")} · ${activePair.phase.toUpperCase()}`
                : "AWAITING PAIR"}
            </span>
            <span>
              {activePair
                ? activePair.eveIntercepted
                  ? "EVE ON FOR THIS PAIR"
                  : "EVE OFF FOR THIS PAIR"
                : eveEnabled
                  ? "EVE ON FOR NEXT PAIR"
                  : "SECURE TRANSMISSION PATH"}
            </span>
          </div>
          {hoveredPhoton && activePair && (
            <div className={`photon-tooltip tooltip-${hoveredPhoton}`}>
              <div className="tooltip-title">
                <span>{hoveredPhoton === "alice" ? "PHOTON A" : "PHOTON B"}</span>
                <span>ITERATION {activePair.iteration}</span>
              </div>
              <strong>{currentAngle(hoveredPhoton)}</strong>
              <span>{activePair.phase === "measured" ? "Measurement registered" : "In flight · visual indicator"}</span>
              <small>PRNG SAMPLE · {currentRandom(hoveredPhoton)}</small>
              {activePair.eveIntercepted && <small className="debug-label">EVE DEBUG · REPLACEMENT PHOTON</small>}
            </div>
          )}
        </div>

        <div className="bench-controls">
          <div className="eve-control">
            <div className="eve-control-copy">
              <strong>Eve interception</strong>
              <small>{eveEnabled ? "ON — Next pair intercepted" : "OFF — Next pair secure"}</small>
            </div>
            <button
              className={`eve-switch ${eveEnabled ? "on" : ""}`}
              type="button"
              role="switch"
              aria-checked={eveEnabled}
              aria-label="Toggle Eve interception"
              onClick={() => setEveEnabled((enabled) => !enabled)}
              disabled={isStarting || isComparing || !!security}
            >
              <span />
            </button>
            <span className={`eve-state ${eveEnabled ? "on" : ""}`}>{eveEnabled ? "ON" : "OFF"}</span>
            <label className="iteration-limit-control">
              <span>PAUSE AT ITERATION</span>
              <input
                type="number"
                min={1}
                max={ITERATION_LIMIT}
                step={1}
                inputMode="numeric"
                placeholder="256"
                aria-label="Optional total iteration target"
                aria-invalid={!iterationLimitValid}
                value={iterationLimitValue}
                onChange={(event) => setIterationLimitValue(event.target.value)}
                disabled={
                  isRunning ||
                  isStarting ||
                  !!activePair ||
                  isComparing ||
                  !!security ||
                  iterationComplete
                }
              />
              <small className={!iterationLimitValid ? "invalid" : ""}>
                {iterationComplete
                  ? "256-iteration limit reached."
                  : !iterationLimitValid
                  ? "Enter a whole number from 1 to 256."
                  : results.length > 0 && !canContinue
                    ? `Raise above ${results.length} or clear to continue.`
                    : "Optional · blank uses 256"}
              </small>
            </label>
          </div>
          <div className="bench-footnote">
            <span><b>!</b> Polarization marker is a changing visualization, not a pre-existing measurable photon state.</span>
            <span>Joint outcomes are sampled before detection.</span>
          </div>
        </div>
      </section>

      <section className="control-strip">
        <div className="run-controls">
          <button
            className={`start-button ${isRunButtonStopping ? "stop-active" : ""}`}
            type="button"
            onClick={() => {
              if (isRunButtonStopping) {
                stop();
              } else {
                void start();
              }
            }}
            disabled={runButtonDisabled}
          >
            <span aria-hidden="true">{isRunButtonStopping ? "■" : "▶"}</span>
            {runButtonLabel}
          </button>
          <button className="reset-button" type="button" onClick={reset} disabled={isRunning || isStarting || isComparing}>
            RESET
          </button>
          <div className="run-status">
            <i className={isRunning ? "status-running" : ""} />
            <span>{status}</span>
          </div>
        </div>
        <div className="progress-block">
          <div className="progress-heading"><span>ITERATION</span><strong>{results.length} <small>/ {progressTarget}</small></strong></div>
          <div className="progress-track"><span style={{ width: `${progress}%` }} /></div>
        </div>
      </section>

      <section className="stats-grid" aria-label="Simulation statistics">
        <div className="stat-card"><span className="stat-label">PHOTON PAIRS</span><strong>{results.length.toString().padStart(3, "0")}<small> / 256</small></strong><span className="stat-detail">fully measured</span></div>
        <div className="stat-card"><span className="stat-label">EVE INTERCEPTED</span><strong>{results.filter((result) => result.eveIntercepted).length.toString().padStart(3, "0")}</strong><span className="stat-detail">replacement photons sent</span></div>
        <div className="stat-card"><span className="stat-label">COMPARISON</span><strong className="cyan-number">{comparisonRows.length.toString().padStart(3, "0")}</strong><span className="stat-detail">{bellTestRows.length} Bell-test measurements</span></div>
        <div className="stat-card"><span className="stat-label">KEY MEASUREMENTS</span><strong>{siftedRows.length.toString().padStart(3, "0")}</strong><span className="stat-detail">from the key-generation pool</span></div>
      </section>

      <section className="data-grid">
        <div className="instrument-panel results-panel">
          <div className="panel-heading results-heading">
            <div>
              <span className="section-index">03 / MEASUREMENT COMPARISON</span>
              <h2>Measurement assignment <span>{comparisonRows.length} / {results.length}</span></h2>
            </div>
            <button
              className="action-button"
              type="button"
              onClick={() => void compare()}
              disabled={results.length === 0 || isRunning || isStarting || !!activePair || isComparing || comparisonComplete || !!security}
            >
              {isComparing ? "COMPARING…" : comparisonComplete ? "COMPARED" : "COMPARE"}
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>ITERATION</th><th>A ANGLE</th><th>A BIT</th><th>B ANGLE</th><th>B BIT</th><th>POOL</th></tr></thead>
              <tbody>
                {comparisonRows.length === 0 ? (
                  <tr className="empty-row"><td colSpan={6}><span className="empty-icon">⌁</span><strong>No measurement results compared yet. Click Compare to begin.</strong><small>{results.length ? `${results.length} completed measurement records are ready.` : "Run a transmission to collect measurement records."}</small></td></tr>
                ) : (
                  comparisonRows.map((row) => {
                    const rowStatus =
                      row.status === "bell"
                        ? "Bell test"
                        : row.status === "key"
                          ? "Key"
                          : "Discard";
                    return (
                      <tr
                        className={`result-row ${row.status === "bell" ? "row-bell-test" : row.status === "key" ? "row-kept" : "row-discarded"}`}
                        key={row.iteration}
                      >
                        <td className="mono">{row.iteration.toString().padStart(3, "0")}</td>
                        <td className="basis-cell">{formatAngle(row.aliceAngle)}<small>ANALYZER</small></td>
                        <td className="bit-cell">{row.aliceBit}</td>
                        <td className="basis-cell">{formatAngle(row.bobAngle)}<small>ANALYZER</small></td>
                        <td className="bit-cell">{row.pool === "key" ? row.bobCorrected : row.bobRaw}</td>
                        <td>
                          <span className={`row-status ${row.status === "bell" ? "bell-test" : row.status === "key" ? "kept" : "discarded"}`}>{rowStatus}</span>
                        </td>
                      </tr>
                    );
                  })
                )}
                <tr ref={rowsEndRef} className="scroll-anchor" aria-hidden="true"><td colSpan={6} /></tr>
              </tbody>
            </table>
          </div>
          <div className="table-footer">
            <span>BELL-TEST PAIRS ARE NEVER KEY PAIRS</span>
            <span>KEY POOL USES MODE-CORRECTED BOB BITS</span>
          </div>
        </div>

        <aside className="instrument-panel security-panel">
          <div className="panel-heading">
            <div><span className="section-index">04 / BELL VERIFICATION</span><h2>CHSH Bell test</h2></div>
            <span className={`security-badge ${security ? security.chsh === null ? "insufficient" : security.passed ? "passed" : "failed" : ""}`}>
              <i /> {security ? security.chsh === null ? "INSUFFICIENT" : security.passed ? "VIOLATION" : "NO VIOLATION" : "PENDING"}
            </span>
          </div>
          <button
            className="action-button security-action"
            type="button"
            onClick={() => void checkSecurity()}
            disabled={!comparisonComplete || !!security || isComparing}
            title={!comparisonComplete ? "Compare the measurement assignments before running CHSH." : "Calculate empirical correlations and the CHSH S value."}
          >
            RUN CHSH BELL TEST
          </button>
          {!comparisonComplete && <p className="stage-hint">Compare the collected measurements to assign Bell, key, and discard results before calculating CHSH.</p>}
          {security && (
            <div className={`security-result ${security.chsh === null ? "insufficient" : security.passed ? "passed" : "failed"}`}>
              <div className="security-message">{security.message}</div>
              <div className="chsh-summary">
                <span>CHSH BELL PARAMETER · S</span>
                <strong>{security.chsh === null ? "—" : security.chsh.toFixed(3)}</strong>
                <small>Classical bound 2 · quantum limit 2.828</small>
                {security.standardError !== null && (
                  <small>Approx. 95% interval · ±{(1.96 * security.standardError).toFixed(3)}</small>
                )}
              </div>
              <div className="security-stats">
                <div><span>BELL SAMPLES</span><strong>{security.bellSamples}</strong></div>
                <div><span>CHSH QUARTETS</span><strong>{security.quartetsConfigured}</strong></div>
                <div><span>KEY SAMPLES</span><strong>{siftedRows.length}</strong></div>
              </div>
              {security.bestQuartet && (
                <p className="correlation-note">
                  Best configured quartet: Alice {security.bestQuartet.aliceAngles.map(formatAngle).join(" / ")} · Bob {security.bestQuartet.bobAngles.map(formatAngle).join(" / ")} · CHSH signs {security.bestQuartet.signs.map((sign) => sign > 0 ? "+" : "−").join(" ")}
                </p>
              )}
              {security.correlations.length > 0 && (
                <div className="correlation-table-wrap">
                  <table className="correlation-table">
                    <thead><tr><th>ALICE</th><th>BOB</th><th>E(a,b)</th><th>N</th></tr></thead>
                    <tbody>
                      {security.correlations.map((correlation) => (
                        <tr key={anglePairKey(correlation.pair)}>
                          <td>{formatAngle(correlation.pair.alice)}</td>
                          <td>{formatAngle(correlation.pair.bob)}</td>
                          <td>{correlation.samples ? correlation.value.toFixed(3) : "—"}</td>
                          <td>{correlation.samples}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="correlation-note">
                Empirical E(a,b) uses raw outcomes; correlated mode follows +cos(Δ), anticorrelated mode −cos(Δ). Bell-test samples are excluded from the key.
              </p>
              {!security.passed && <p className="warning-note">No final key is available unless the Bell test violates the classical CHSH bound.</p>}
            </div>
          )}
        </aside>
      </section>

      <section className={`instrument-panel key-panel final-key-panel ${security?.passed ? "key-unlocked" : ""}`}>
        <div className="panel-heading">
          <div><span className="section-index">05 / FINAL SECRET</span><h2>Final key</h2></div>
          <span className={`key-match ${keysMatch ? "match" : ""}`}><i />{security?.passed ? keysMatch ? "KEYS IN SYNC" : "KEY MISMATCH" : "LOCKED"}</span>
        </div>
        {!security ? (
          <div className="locked-message"><span className="lock-symbol">◇</span><strong>Key generation is locked</strong><small>Compare results and observe a CHSH violation before revealing the key-pool bits.</small></div>
        ) : security.passed ? (
          <div className="final-key-content">
            <div className="key-stream-grid">
              <div className="key-stream"><div><span className="stream-dot alice-dot" /> ALICE REMAINING KEY</div><code>{finalBits}</code></div>
              <div className="key-stream"><div><span className="stream-dot bob-dot" /> BOB CORRECTED KEY</div><code>{formatBits(bobKey)}</code></div>
            </div>
            <div className="key-metrics">
              <div><span>SECRET BITS RETAINED</span><strong>{aliceKey.length}</strong></div>
              <div><span>BELL SAMPLES</span><strong>{security.bellSamples}</strong></div>
              <div><span>AGREEMENT</span><strong>{keysMatch ? "100" : "0"}<small>%</small></strong></div>
            </div>
            <div className="binary-key"><div><span>FINAL KEY · BINARY</span><span>{aliceKey.length} BITS</span></div><code>{finalBits}</code></div>
            <div className="hex-key"><span>HEX</span><code>{toHex(aliceKey)}</code><button type="button" onClick={() => void copyKey()} disabled={!aliceKey.length}>COPY KEY</button></div>
            <div className="copy-status" aria-live="polite">{copyStatus}</div>
            {aliceKey.length === 0 && <p className="warning-note">No key-generation measurements were collected in this run.</p>}
          </div>
        ) : (
          <div className={`key-discarded ${security.chsh === null ? "insufficient" : ""}`}><strong>{security.chsh === null ? "Insufficient Bell-test measurements" : "Bell test did not violate CHSH"}</strong><span>No usable final secret is available. Adjust the angle pools and run a new transmission.</span></div>
        )}
      </section>

      <details className="instrument-panel randomness-panel">
        <summary>
          <span><span className="section-index">06 / RANDOMNESS AUDIT</span><strong>Environmental seed &amp; PRNG</strong><small>Experimental deterministic randomness · not quantum randomness</small></span>
          <span className="random-summary">{randomness ? randomness.source.toUpperCase() : "NOT INITIALIZED"}<b>⌄</b></span>
        </summary>
        <div className="randomness-content">
          {!randomness ? <p>Start a transmission to generate the seed and retrieve the environmental readings.</p> : (
            <>
              <div className="seed-status"><span className="status-pip" /><span>{randomness.message}</span><strong>{randomness.source.toUpperCase()}</strong></div>
              <div className="seed-hash"><span>SHA-256 SEED HASH</span><code>{randomness.seedHash}</code></div>
              <div className="seed-hash prng-output"><span>LAST HMAC-SHA-256 PRNG OUTPUT · HEX (SHORT)</span><code>{prngOutput}</code></div>
              <div className="environment-table">
                <div className="environment-head"><span>LOCATION</span><span>COORDINATES</span><span>TEMP</span><span>HUMIDITY</span><span>WIND</span><span>PRESSURE</span></div>
                {randomness.coordinates.map((coordinate, index) => {
                  const reading = randomness.weather[index];
                  return <div className="environment-row" key={`${coordinate.latitude}-${coordinate.longitude}`}><span>POINT 0{index + 1}</span><code>{coordinate.latitude.toFixed(4)}°, {coordinate.longitude.toFixed(4)}°</code><span>{reading ? `${reading.temperature.toFixed(1)} °C` : "fallback"}</span><span>{reading ? `${reading.humidity.toFixed(0)} %` : "fallback"}</span><span>{reading ? `${reading.windSpeed.toFixed(1)} km/h` : "fallback"}</span><span>{reading ? `${reading.pressure.toFixed(1)} hPa` : "fallback"}</span></div>;
                })}
              </div>
              <p className="random-disclaimer">Weather data and timing seed the HMAC-SHA-256 counter generator. Weather failure uses Web Crypto directly. This is not a physical quantum random-number generator.</p>
            </>
          )}
        </div>
      </details>

      <footer className="page-footer">
        {/* <div className="footer-description">
          <span>Statistical Bell-pair simulation · Educational security check · NOT a loophole-free Bell test</span>
        </div> */}
        <div className="footer-attribution">
          <span>Designed &amp; Developed by <span className="footer-name">Rohit C</span></span>
          <div className="footer-contact">
            <a href="https://www.rohitc.in" target="_blank" rel="noreferrer">www.rohitc.in</a>
            <span aria-hidden="true">|</span>
            <a href="mailto:official@rohitc.in">official@rohitc.in</a>
          </div>
        </div>
      </footer>
    </main>
  );
}
