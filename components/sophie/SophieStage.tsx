"use client";

import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { VRMLoaderPlugin, VRMUtils, type VRM, type VRMHumanBoneName } from "@pixiv/three-vrm";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Emotion } from "@/lib/sophie/protocol";
import { VISEMES, type AvatarControl, type SpeechTrack, type Viseme } from "./avatarControl";

export const SOPHIE_MODEL_URL = "/models/sophie.vrm";

export type AvatarStatus = "loading" | "ready" | "missing";

type StageProps = {
  control: RefObject<AvatarControl>;
  onStatusChange: (status: AvatarStatus) => void;
  /** Download progress, 0 to 100; null when the server doesn't say how big the file is. */
  onProgress?: (percent: number | null) => void;
};

/** Head height of a typical VRoid model, used until the real model has loaded. */
const DEFAULT_HEAD_Y = 1.35;

export default function SophieStage({ control, onStatusChange, onProgress }: StageProps) {
  const [headY, setHeadY] = useState(DEFAULT_HEAD_Y);

  return (
    <Canvas camera={{ position: [0, 1.38, 1.65], fov: 30, near: 0.1, far: 20 }} dpr={[1, 2]} gl={{ antialias: true, alpha: true }}>
      <CameraRig headY={headY} />
      {/* Soft, slightly cool light: VRoid's toon (MToon) shading washes out under strong light,
          especially on pale hair and white clothes. */}
      <ambientLight intensity={0.45} />
      <directionalLight position={[1, 2, 2]} intensity={1.05} />
      <directionalLight position={[-2, 1, -1]} intensity={0.5} color="#a5b4fc" />
      <Avatar control={control} onStatusChange={onStatusChange} onProgress={onProgress} onHeadMeasured={setHeadY} />
    </Canvas>
  );
}

/**
 * Bust-up framing measured from the model's own head, so a taller or shorter model is
 * framed the same way. Steps back on narrow (portrait) screens so the face isn't cramped.
 */
function CameraRig({ headY }: { headY: number }) {
  const camera = useThree((state) => state.camera);
  const aspect = useThree((state) => state.size.width / state.size.height);

  useEffect(() => {
    const portrait = aspect < 0.8;
    camera.position.set(0, headY + (portrait ? 0.01 : 0.03), portrait ? 2.25 : 1.7);
    camera.lookAt(0, headY - (portrait ? 0.15 : 0.08), 0);
  }, [camera, aspect, headY]);

  return null;
}

type Mood = Exclude<Emotion, "neutral">;
const MOODS: Mood[] = ["happy", "relaxed", "surprised", "sad", "angry"];

/**
 * Each mood built from VRoid's separate eye and mouth morphs. VRoid's own presets (the
 * VRM "happy" etc.) move eyes, brows and mouth as one shape: "happy" closes the eyes and
 * opens the mouth, so at partial strength she looks sleepy, and it stacks badly with
 * blinking and the vowel mouth shapes. Split, the mood's mouth can give way while she
 * talks and its eyes can stay open.
 */
const MOOD_FACES: Record<Mood, { eyes: Record<string, number>; mouth: Record<string, number>; eyesClosed: number }> = {
  happy: { eyes: { Fcl_EYE_Fun: 0.6, Fcl_BRW_Fun: 0.6 }, mouth: { Fcl_MTH_Fun: 1 }, eyesClosed: 0.35 },
  relaxed: { eyes: { Fcl_EYE_Fun: 0.35, Fcl_BRW_Fun: 0.3 }, mouth: { Fcl_MTH_Up: 0.6 }, eyesClosed: 0.2 },
  surprised: { eyes: { Fcl_EYE_Surprised: 0.6, Fcl_BRW_Surprised: 0.8 }, mouth: { Fcl_MTH_Surprised: 0.4 }, eyesClosed: 0 },
  sad: { eyes: { Fcl_EYE_Sorrow: 0.5, Fcl_BRW_Sorrow: 0.8 }, mouth: { Fcl_MTH_Sorrow: 0.5 }, eyesClosed: 0.25 },
  angry: { eyes: { Fcl_EYE_Angry: 0.4, Fcl_BRW_Angry: 0.7 }, mouth: { Fcl_MTH_Angry: 0.4 }, eyesClosed: 0.2 },
};
const MOOD_MORPHS = [...new Set(MOODS.flatMap((m) => [...Object.keys(MOOD_FACES[m].eyes), ...Object.keys(MOOD_FACES[m].mouth)]))];
/** For models without VRoid's morphs: the VRM presets, kept gentle. */
const PRESET_STRENGTH = 0.45;

/** How wide each vowel opens at the peak of a syllable. */
const VOWEL_OPEN: Record<Viseme, number> = { aa: 0.7, ih: 0.5, ou: 0.55, ee: 0.5, oh: 0.62 };

/** How long a mood lingers after Sophie stops talking. */
const EMOTION_HOLD_S = 5;
const WAVE_S = 2.8;
const NOD_S = 0.7;

/** Morph targets of the face by name (a merged face can span several meshes). */
type FaceMorphs = Map<string, { mesh: THREE.Mesh; index: number }[]>;

function findFaceMorphs(root: THREE.Object3D): FaceMorphs {
  const morphs: FaceMorphs = new Map();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.morphTargetDictionary || !mesh.morphTargetInfluences) return;
    for (const [name, index] of Object.entries(mesh.morphTargetDictionary)) {
      if (!morphs.has(name)) morphs.set(name, []);
      morphs.get(name)!.push({ mesh, index });
    }
  });
  return morphs;
}

/** Loudness (RMS) at which the mouth is fully open, and below which it stays shut. */
const LOUD = 0.1;
const QUIET = 0.01;

/**
 * The vowel being said right now and how open the mouth is. The vowel comes from the
 * syllable clock; how far the mouth opens comes from the voice's actual loudness when it
 * can be measured, and otherwise from a per-syllable open-and-close rhythm.
 */
function mouthAt(
  track: SpeechTrack | null,
  speaking: boolean,
  nowMs: number,
  level: (() => number) | null,
): [Viseme | null, number] {
  if (level && track) {
    const loudness = Math.min(1, Math.max(0, (level() - QUIET) / (LOUD - QUIET)));
    const index = Math.floor((nowMs - track.startedAt) / track.moraMs);
    const mora = track.morae[Math.min(Math.max(index, 0), track.morae.length - 1)];
    // ん and っ are still voiced a little: a small, nearly closed shape.
    const viseme = mora?.viseme ?? "ih";
    return [viseme, VOWEL_OPEN[viseme] * loudness * (mora?.viseme ? 1 : 0.4)];
  }
  if (!track || track.morae.length === 0) {
    // Nothing to follow (a subtitle-only line): small, soft movement.
    return speaking ? ["aa", 0.15 + 0.15 * Math.abs(Math.sin(nowMs / 140))] : [null, 0];
  }
  const position = (nowMs - track.startedAt) / track.moraMs;
  const index = Math.floor(position);
  if (index < 0) return [null, 0];
  if (index >= track.morae.length) {
    // The voice is running longer than estimated: keep moving gently until it ends.
    return speaking ? ["aa", 0.12 + 0.18 * Math.abs(Math.sin(position * Math.PI))] : [null, 0];
  }
  const viseme = track.morae[index].viseme;
  if (!viseme) return [null, 0];
  // Opens and partly closes once per syllable, as the jaw does between consonants.
  return [viseme, VOWEL_OPEN[viseme] * (0.35 + 0.65 * Math.sin((position - index) * Math.PI))];
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const easeOut = (x: number) => 1 - (1 - clamp01(x)) ** 3;
const easeInOut = (x: number) => {
  const c = clamp01(x);
  return c * c * (3 - 2 * c);
};
/** Raised quickly at the start of a gesture, lowered gently at its end. */
function lift(age: number, duration: number) {
  if (age <= 0 || age >= duration) return 0;
  return easeOut(age / 0.45) * (1 - easeInOut((age - (duration - 0.65)) / 0.65));
}

/** Moves `current` toward `target`; `rate` is roughly "how many times per second". */
function approach(current: number, target: number, rate: number, delta: number) {
  return current + (target - current) * Math.min(1, delta * rate);
}

/** 0 → 1 → 0 over a gesture's life, with `edge` seconds to ease in and out. */
function envelope(elapsed: number, duration: number, edge: number) {
  if (elapsed <= 0 || elapsed >= duration) return 0;
  const x = Math.min(elapsed / edge, (duration - elapsed) / edge, 1);
  return x * x * (3 - 2 * x);
}

function Avatar({
  control,
  onStatusChange,
  onProgress,
  onHeadMeasured,
}: StageProps & { onHeadMeasured: (y: number) => void }) {
  const [vrm, setVrm] = useState<VRM | null>(null);
  const [headY, setHeadY] = useState(DEFAULT_HEAD_Y);
  const scene = useThree((state) => state.scene);
  const lookTarget = useMemo(() => new THREE.Object3D(), []);
  const faceMorphs = useRef<FaceMorphs | null>(null);
  // Smoothed values carried from frame to frame.
  const anim = useRef({ thinking: 0, talking: 0, nextBlink: 2, blinkStart: -1, weights: {} as Record<string, number> });

  useEffect(() => {
    let disposed = false;
    let loaded: VRM | null = null;
    let lastPercent: number | null = -1;
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    onStatusChange("loading");
    loader
      .loadAsync(SOPHIE_MODEL_URL, (event) => {
        const percent = event.total ? Math.floor((event.loaded / event.total) * 100) : null;
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress?.(percent);
        }
      })
      .then((gltf) => {
        const model = gltf.userData.vrm as VRM | undefined;
        if (!model) throw new Error("not a VRM file");
        VRMUtils.removeUnnecessaryVertices(gltf.scene);
        VRMUtils.combineSkeletons(gltf.scene);
        VRMUtils.rotateVRM0(model);
        model.scene.traverse((object) => {
          object.frustumCulled = false;
        });
        if (disposed) {
          VRMUtils.deepDispose(model.scene);
          return;
        }

        model.scene.updateMatrixWorld(true);
        const head = model.humanoid?.getNormalizedBoneNode("head")?.getWorldPosition(new THREE.Vector3());
        const measured = head && head.y > 0.3 ? head.y : DEFAULT_HEAD_Y;
        if (model.lookAt) model.lookAt.target = lookTarget;
        const morphs = findFaceMorphs(model.scene);
        faceMorphs.current = MOOD_MORPHS.every((name) => morphs.has(name)) ? morphs : null;

        loaded = model;
        setHeadY(measured);
        onHeadMeasured(measured);
        setVrm(model);
        onStatusChange("ready");
      })
      .catch((error) => {
        console.warn(`Sophie model could not load from ${SOPHIE_MODEL_URL}`, error);
        if (!disposed) onStatusChange("missing");
      });

    return () => {
      disposed = true;
      if (loaded) VRMUtils.deepDispose(loaded.scene);
    };
  }, [onStatusChange, onProgress, onHeadMeasured, lookTarget]);

  useEffect(() => {
    if (!vrm) return;
    scene.add(vrm.scene);
    scene.add(lookTarget);
    return () => {
      scene.remove(vrm.scene);
      scene.remove(lookTarget);
    };
  }, [vrm, scene, lookTarget]);

  useFrame((state, delta) => {
    if (!vrm) return;
    const c = control.current;
    const a = anim.current;
    const t = state.clock.elapsedTime;
    const now = performance.now() / 1000;
    const bone = (name: VRMHumanBoneName) => vrm.humanoid?.getNormalizedBoneNode(name);

    a.thinking = approach(a.thinking, c.thinking ? 1 : 0, 4, delta);
    const gestureAge = c.gesture ? now - c.gesture.at / 1000 : Infinity;
    const waveAge = c.gesture?.name === "wave" ? gestureAge : Infinity;
    const nodAge = c.gesture?.name === "nod" ? gestureAge : Infinity;
    // Wave: the upper arm leads, the forearm follows a moment later, and the hand swings
    // a beat behind the forearm, so the motion flows instead of moving as one rigid piece.
    const upper = lift(waveAge, WAVE_S);
    const lower = lift(waveAge - 0.1, WAVE_S - 0.1);
    const swingAmount = envelope(waveAge - 0.35, WAVE_S - 0.95, 0.3);
    // Only computed during a wave: with no wave, waveAge is Infinity and sin(Infinity) is
    // NaN, which would poison the arm's rotation even when multiplied by zero.
    const swing = swingAmount > 0 ? (waveAge - 0.35) * 12 : 0;

    // ── Body: relaxed standing pose with a slow breath ─────────────────────────────
    const breath = Math.sin(t * 1.6);
    const set = (name: VRMHumanBoneName, x: number, y: number, z: number) => {
      bone(name)?.rotation.set(x, y, z);
    };
    set("leftUpperArm", 0, 0, -1.22 + breath * 0.015);
    set("leftLowerArm", 0, 0, -0.12);
    // Right arm: down at rest; for a wave, elbow low and the hand by the face.
    set("rightUpperArm", 0, 0, THREE.MathUtils.lerp(1.22 - breath * 0.015, 0.8, upper) + 0.03 * Math.sin(swing) * swingAmount);
    set(
      "rightLowerArm",
      0,
      THREE.MathUtils.lerp(0, -0.3, lower),
      THREE.MathUtils.lerp(0.12, -2.3, lower) + 0.2 * Math.sin(swing) * swingAmount,
    );
    set("rightHand", 0, 0, 0.25 * Math.sin(swing - 0.9) * swingAmount);
    set("spine", breath * 0.012, 0, 0);
    const chest = bone("chest") ?? bone("upperChest");
    chest?.rotation.set(breath * 0.01, 0, -upper * 0.03);

    // ── Head: idle sway + follow cursor + thinking tilt + nod ──────────────────────
    const nod = nodAge < NOD_S ? 0.13 * Math.sin((nodAge / NOD_S) * Math.PI * 2) * (1 - nodAge / NOD_S) : 0;
    bone("head")?.rotation.set(
      -state.pointer.y * 0.06 - a.thinking * 0.08 + Math.max(nod, 0),
      Math.sin(t * 0.5) * 0.04 + state.pointer.x * 0.12 * (1 - a.thinking),
      Math.sin(t * 0.7) * 0.025 + a.thinking * 0.13 + upper * 0.05,
    );

    // ── Eyes: follow the cursor; glance up and aside while thinking ────────────────
    lookTarget.position.set(
      THREE.MathUtils.lerp(state.pointer.x * 0.6, 0.45, a.thinking),
      headY + THREE.MathUtils.lerp(0.05 + state.pointer.y * 0.35, 0.45, a.thinking),
      1.6,
    );

    const expressions = vrm.expressionManager;
    if (expressions) {
      const w = a.weights;
      const smooth = (name: string, target: number, rate: number) => {
        w[name] = approach(w[name] ?? 0, target, rate, delta);
        expressions.setValue(name, w[name]);
      };

      // Mood: hold while talking and a few seconds after, then ease back to neutral.
      const mood = c.speaking || now - c.emotionAt / 1000 < EMOTION_HOLD_S ? c.emotion : "neutral";
      for (const name of MOODS) w[`mood:${name}`] = approach(w[`mood:${name}`] ?? 0, mood === name ? 1 : 0, 4, delta);
      if (!faceMorphs.current) {
        for (const name of MOODS) expressions.setValue(name, w[`mood:${name}`] * PRESET_STRENGTH);
      }

      // Mouth: open and close once per syllable, following the voice's syllable clock.
      const [viseme, open] = mouthAt(c.speech, c.speaking, performance.now(), c.voiceLevel);
      let talking = 0;
      for (const name of VISEMES) {
        smooth(name, viseme === name ? open : 0, 22);
        talking += w[name];
      }

      // Blink at natural, irregular intervals (2–6 s); each blink lasts ~0.15 s. Less when
      // the mood already narrows the eyes, so they never close past shut.
      if (t >= a.nextBlink) {
        a.blinkStart = t;
        a.nextBlink = t + 2 + Math.random() * 4;
      }
      const blinkAge = t - a.blinkStart;
      const narrowed = MOODS.reduce((sum, name) => sum + w[`mood:${name}`] * MOOD_FACES[name].eyesClosed, 0);
      const blink = blinkAge >= 0 && blinkAge < 0.15 ? Math.sin((blinkAge / 0.15) * Math.PI) : 0;
      expressions.setValue("blink", blink * (1 - narrowed));
      a.talking = talking;
    }

    vrm.update(delta);

    // Moods go straight onto VRoid's eye and mouth morphs, after the VRM expressions have
    // been applied. The mood's mouth gives way to the syllables while she talks.
    const morphs = faceMorphs.current;
    if (morphs) {
      const mouthRoom = 1 - Math.min(1, a.talking * 1.6);
      const totals = new Map<string, number>(MOOD_MORPHS.map((name) => [name, 0]));
      for (const name of MOODS) {
        const weight = a.weights[`mood:${name}`] ?? 0;
        if (weight === 0) continue;
        const face = MOOD_FACES[name];
        for (const [morph, value] of Object.entries(face.eyes)) totals.set(morph, totals.get(morph)! + value * weight);
        for (const [morph, value] of Object.entries(face.mouth)) totals.set(morph, totals.get(morph)! + value * weight * mouthRoom);
      }
      for (const [morph, value] of totals) {
        for (const { mesh, index } of morphs.get(morph) ?? []) mesh.morphTargetInfluences![index] = Math.min(1, value);
      }
    }
  });

  return null;
}
