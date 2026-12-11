import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import { convertRigToCubismPackage } from '../scripts/layers-to-cubism.js';
import type { CubismPartSource } from '../src/utils/cubismBuilder.js';
import { normalizeLandmarks } from '../src/utils/rigArchive.js';
import { drawAtlasPage, packAtlas, visibleLayers } from '../src/utils/vts/atlas.js';
import { writeMoc3 } from '../src/utils/vts/moc3.js';
import { buildCubismCmo3Project } from '../src/utils/vts/cmo3.js';
import { buildVtsPackage } from '../src/utils/vts/package.js';
import { defringePartRgba, repairDecomposedParts } from '../src/utils/vts/repair.js';
import { buildRuntimeRig } from '../src/utils/vts/rig.js';
import { generateRigQaAudit } from '../src/utils/vts/auditSheet.js';
import { importPsdToAvatarModel } from '../src/utils/psdImporter.js';
import { buildGroupedPsd } from '../src/utils/psdBuilder.js';
import { ThinPlateSpline2D, computeHairLockDepth, extractHeadContour } from '../src/utils/vts/tps.js';

test('the CLI converts a legacy layer bundle into a self-contained animated model', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'koma-vts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = new JSZip();
  const roles = ['body', 'head_base', 'eye_l', 'eye_r', 'eye_closed', 'mouth', 'mouth_open', 'front_hair', 'back_hair'];
  const parts = roles.map((role) => ({ role, file: role + '.png', visible: role !== 'back_hair' }));
  const layer = new PNG({ width: 16, height: 24 });
  layer.data.fill(255);
  for (const part of parts) archive.file(part.file, PNG.sync.write(layer));
  archive.file('rig.model.json', JSON.stringify({ name: 'Test', parts }));
  const input = path.join(dir, 'parts.zip');
  const output = path.join(dir, 'runtime.zip');
  await writeFile(input, await archive.generateAsync({ type: 'nodebuffer' }));
  const result = await convertRigToCubismPackage(input, output, 'Avatar', 'runtime');
  assert.equal(result.layerCount, 9); // One hidden layer and two independent closed eyelids.

  const zip = await JSZip.loadAsync(await readFile(output), { checkCRC32: true });
  const folder = zip.folder('Avatar')!;
  const json = async (name: string) => JSON.parse(await folder.file(name)!.async('string'));
  const model = await json('Avatar.model3.json');
  const refs = model.FileReferences;
  const display = await json(refs.DisplayInfo);
  assert.deepEqual(model.Groups.map((group: { Ids: string[] }) => group.Ids), [
    ['ParamEyeLOpen', 'ParamEyeROpen'], ['ParamMouthOpenY'],
  ]);
  const atlas = PNG.sync.read(await folder.file(refs.Textures[0])!.async('nodebuffer'));
  assert.equal(atlas.width, 512);
  assert.equal(atlas.data[(4 * atlas.width + 4) * 4 + 3], 255);
  const physics = await json(refs.Physics);
  assert.equal(physics.Meta.PhysicsSettingCount, 1);
  assert.equal(physics.Meta.TotalInputCount, physics.PhysicsSettings[0].Input.length);
  assert.equal(physics.PhysicsSettings[0].Output[0].Destination.Id, 'ParamHairFront');

  // Read the Cubism 3.00 section table independently of the writer.
  const moc = await folder.file(refs.Moc)!.async('nodebuffer');
  assert.equal(moc.toString('ascii', 0, 4), 'MOC3');
  assert.equal(moc[4], 1);
  const section = (index: number) => moc.readUInt32LE(64 + index * 4);
  assert.equal(moc.readUInt32LE(section(0) + 4 * 4), result.layerCount);
  assert.equal(moc.readUInt32LE(section(0) + 5 * 4), display.Parameters.length);
  assert.equal(moc.readFloatLE(section(1) + 12), 16);
  assert.equal(moc.readFloatLE(section(1) + 16), 24);
  for (const [i, param] of display.Parameters.entries()) {
    const start = section(50) + i * 64;
    assert.equal(moc.toString('ascii', start, moc.indexOf(0, start)), param.Id);
  }
});

test('a body-only model omits unavailable tracking groups and physics, and rejects empty artwork', async () => {
  const body: CubismPartSource = {
    id: 'body', name: 'Body', role: 'body', zIndex: 1, rgba: new Uint8ClampedArray([1, 2, 3, 255]),
  };
  const input = { name: '身体', width: 1, height: 1, parts: [body] };
  const encode = async (data: Uint8ClampedArray, size: number) => {
    const png = new PNG({ width: size, height: size });
    png.data = Buffer.from(data);
    return PNG.sync.write(png);
  };
  const { zip, modelId } = await buildVtsPackage(input, encode);
  const model = JSON.parse(await zip.file(`${modelId}/${modelId}.model3.json`)!.async('string'));
  assert.deepEqual(model.Groups, []);
  assert.equal(model.FileReferences.Physics, undefined);
  body.rgba.fill(0);
  await assert.rejects(buildVtsPackage(input, encode), /图层/);
});

test('large layers span atlas pages without changing draw order', () => {
  const part: CubismPartSource = { id: 'a', name: 'A', role: 'custom', zIndex: 0, rgba: new Uint8ClampedArray() };
  const layer = { part, left: 0, top: 0, right: 3000, bottom: 3200, detached: false };
  const { size, pages, tiles } = packAtlas([layer, { ...layer, bottom: 3800 }]);
  assert.equal(size, 4096);
  assert.equal(pages, 2);
  assert.deepEqual(tiles.map((tile) => tile.page), [1, 0]);
});

test('multi-angle ±60° rig creates 5-depth counter-parallax, dynamic drawOrder, and opaque-preserving crossfade', () => {
  const width = 64;
  const height = 96;
  const solid = () => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    rgba.fill(255);
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'front' },
    { id: 'twin_l', name: 'TwinL', role: 'twin_tail_l', zIndex: 15, rgba: solid(), view: 'front' },
    { id: 'twin_r', name: 'TwinR', role: 'twin_tail_r', zIndex: 16, rgba: solid(), view: 'front' },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: solid(), view: 'front' },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: solid(), view: 'front' },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: solid(), view: 'front' },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'front' },
    { id: 'back_l', name: 'BackL', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'left' },
    { id: 'head_l', name: 'HeadL', role: 'head_base', zIndex: 40, rgba: solid(), view: 'left' },
    { id: 'eye_l_left', name: 'EyeLeft', role: 'eye_l', zIndex: 50, rgba: solid(), view: 'left' },
    { id: 'front_l', name: 'FrontL', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'left' },
    { id: 'back_r', name: 'BackR', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'right' },
    { id: 'head_r', name: 'HeadR', role: 'head_base', zIndex: 40, rgba: solid(), view: 'right' },
    { id: 'eye_r_right', name: 'EyeRight', role: 'eye_r', zIndex: 50, rgba: solid(), view: 'right' },
    { id: 'front_r', name: 'FrontR', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'right' },
  ];
  const lm = normalizeLandmarks(undefined);
  const layers = visibleLayers({ name: 'Multi60', width, height, landmarks: lm, parts, maxYawDeg: 60 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 60 });

  // Verify ParamAngleX spans [-60, 60]
  const angleX = rig.parameters.find((p) => p.id === 'ParamAngleX')!;
  assert.equal(angleX.keys[0], -60);
  assert.equal(angleX.keys.at(-1), 60);

  // Verify true 3D opposite depth parallax: at +AngleX (AngleY=0), WarpDepthBack shifts left while WarpDepthFront shifts right
  const backWarp = rig.warps.find((w) => w.id === 'WarpDepthBack')!;
  const frontWarp = rig.warps.find((w) => w.id === 'WarpDepthFront')!;
  const midYOffset = angleX.keys.length; // AngleY=0 row (index 1 * angleX.keys.length)
  const zeroIdx = midYOffset + angleX.keys.indexOf(0);
  const posIdx = midYOffset + angleX.keys.indexOf(31);
  // Sample center-head vertex (u=0.5, v~0.25)
  const sampleCenter = (w: typeof backWarp, frameIdx: number) => {
    const col = Math.floor(w.columns / 2);
    const row = Math.floor(w.rows * 0.25);
    return w.frames[frameIdx][(row * (w.columns + 1) + col) * 2];
  };
  assert.ok(sampleCenter(backWarp, posIdx) < sampleCenter(backWarp, zeroIdx), 'back hair must counter-shift left on right yaw');
  assert.ok(sampleCenter(frontWarp, posIdx) > sampleCenter(frontWarp, zeroIdx), 'front hair must shift right on right yaw');

  // Verify dynamic per-keyform drawOrder on twin_tail_l (tucks behind back_hair when turning left <= -31°)
  const twinL = rig.meshes.find((m) => m.id.includes('twin_tail_l'))!;
  assert.ok(twinL.drawOrder && twinL.drawOrder.length === twinL.frames.length);
  const minTwinOrder = Math.min(...twinL.drawOrder);
  const maxTwinOrder = Math.max(...twinL.drawOrder);
  assert.ok(minTwinOrder < 100 && maxTwinOrder >= 100, 'far twin-tail must dynamically drop behind back_hair');

  // Verify opaque-preserving crossfade at ±35° midpoint (combined alpha > 0.9)
  const headFront = rig.meshes.find((m) => m.id.endsWith('_head_base'))!;
  const headLeft = rig.meshes.find((m) => m.id.endsWith('_head_base_left'))!;
  const midLeftKey = angleX.keys.indexOf(-35);
  const aFront = headFront.opacity[midLeftKey];
  const aLeft = headLeft.opacity[midLeftKey];
  const combinedAlpha = 1 - (1 - aFront) * (1 - aLeft);
  assert.ok(combinedAlpha > 0.9, `expected solid crossfade (>0.9), got ${combinedAlpha}`);
  assert.equal(headLeft.opacity[angleX.keys.indexOf(-60)], 1);
  assert.equal(headFront.opacity[angleX.keys.indexOf(-60)], 0);

  // Verify MOC3 binary encodes [-60, 60] min/max for ParamAngleX
  const moc = Buffer.from(writeMoc3(rig));
  assert.equal(moc.toString('ascii', 0, 4), 'MOC3');
  const section = (index: number) => moc.readUInt32LE(64 + index * 4);
  assert.equal(moc.readFloatLE(section(51)), 60); // ParamAngleX max
  assert.equal(moc.readFloatLE(section(52)), -60); // ParamAngleX min
});

test('continuous ±60° 3D spherical head-proxy rig has 9 dense monotonic keyforms, head clipping, and zero crossfade jumps', () => {
  const width = 64;
  const height = 96;
  const solid = () => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    rgba.fill(255);
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'part_back_hair_ear_l', name: 'EarL', role: 'custom', zIndex: 8, rgba: solid() },
    { id: 'part_back_hair_ear_r', name: 'EarR', role: 'custom', zIndex: 9, rgba: solid() },
    { id: 'part_back_hair', name: 'Back', role: 'back_hair', zIndex: 10, rgba: solid() },
    { id: 'part_twin_tail_l', name: 'TwinL', role: 'twin_tail_l', zIndex: 15, rgba: solid() },
    { id: 'part_twin_tail_r', name: 'TwinR', role: 'twin_tail_r', zIndex: 16, rgba: solid() },
    { id: 'part_body', name: 'Body', role: 'body', zIndex: 25, rgba: solid() },
    { id: 'part_head_base', name: 'Head', role: 'head_base', zIndex: 40, rgba: solid() },
    { id: 'part_eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: solid() },
    { id: 'part_eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: solid() },
    { id: 'part_nose_3d_l', name: 'NoseL', role: 'custom', zIndex: 55, rgba: solid() },
    { id: 'part_mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: solid() },
    { id: 'part_front_hair', name: 'Front', role: 'front_hair', zIndex: 70, rgba: solid() },
  ];
  const lm = normalizeLandmarks(undefined);
  const layers = visibleLayers({ name: 'Continuous60', width, height, landmarks: lm, parts, maxYawDeg: 60 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 60 });

  // 9 dense continuous keyforms [-60, -45, -30, -15, 0, 15, 30, 45, 60]
  const angleX = rig.parameters.find((p) => p.id === 'ParamAngleX')!;
  assert.deepEqual(angleX.keys, [-60, -45, -30, -15, 0, 15, 30, 45, 60]);

  // Head base stays 100% solid across all angles (no crossfade switch!)
  const headIdx = rig.meshes.findIndex((m) => m.id.includes('_head_base'));
  assert.ok(headIdx >= 0);
  assert.ok(rig.meshes[headIdx].opacity.every((a) => a === 1));

  // Eyes and mouth clip cleanly to head_base silhouette at ±60°
  const eyeL = rig.meshes.find((m) => m.id.includes('_eye_l'))!;
  const mouth = rig.meshes.find((m) => m.id.includes('_mouth'))!;
  assert.equal(eyeL.mask, headIdx);
  assert.equal(mouth.mask, headIdx);

  // Monotonic spherical projection: WarpDepthFace never folds backward along X even at +60°!
  const faceWarp = rig.warps.find((w) => w.id === 'WarpDepthFace')!;
  const midYOffset = angleX.keys.length; // AngleY=0 row
  const frame60 = faceWarp.frames[midYOffset + angleX.keys.indexOf(60)];
  const midRow = Math.floor(faceWarp.rows * 0.28);
  for (let col = 1; col <= faceWarp.columns; col++) {
    const xPrev = frame60[(midRow * (faceWarp.columns + 1) + (col - 1)) * 2];
    const xCurr = frame60[(midRow * (faceWarp.columns + 1) + col) * 2];
    assert.ok(xCurr > xPrev, `expected monotonic X at +60° (col ${col}: ${xPrev} -> ${xCurr})`);
  }

  // Independent 3D bunny ear warps exist and swap drawOrder on left/right turns
  assert.ok(rig.warps.some((w) => w.id === 'WarpBunnyEarL'));
  assert.ok(rig.warps.some((w) => w.id === 'WarpBunnyEarR'));
  const earL = rig.meshes.find((m) => m.id.includes('bunny_ear_l'))!;
  assert.ok(earL.drawOrder && Math.min(...earL.drawOrder) < 100);
});

test('ThinPlateSpline2D accurately maps control points and interpolates smoothly in between', () => {
  const from: Array<[number, number]> = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [0, 0],
  ];
  const to: Array<[number, number]> = [
    [-1.05, -0.95],
    [0.85, -1.0],
    [0.9, 1.05],
    [-1.0, 1.0],
    [0.25, -0.05],
  ];
  const tps = new ThinPlateSpline2D(from, to, 1e-4);

  for (let i = 0; i < from.length; i++) {
    const [mx, my] = tps.map(from[i][0], from[i][1]);
    assert.ok(Math.abs(mx - to[i][0]) < 1e-3, `control ${i} X mismatch: ${mx} vs ${to[i][0]}`);
    assert.ok(Math.abs(my - to[i][1]) < 1e-3, `control ${i} Y mismatch: ${my} vs ${to[i][1]}`);
  }

  // Smooth monotonicity along horizontal midline y = 0
  let prevX = -Infinity;
  for (let s = -1; s <= 1.0001; s += 0.1) {
    const [mx, my] = tps.map(s, 0);
    assert.ok(Number.isFinite(mx) && Number.isFinite(my));
    assert.ok(mx > prevX, `TPS non-monotonic at s=${s}: ${prevX} -> ${mx}`);
    prevX = mx;
  }
});

test('defringePartRgba removes white semi-transparent halo pixels around an opaque pink region while preserving alpha', () => {
  const width = 16;
  const height = 16;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const idx = (y * width + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  // Opaque pink core (6..9, 6..9)
  for (let y = 6; y <= 9; y++) {
    for (let x = 6; x <= 9; x++) {
      setPx(x, y, 240, 140, 185, 255);
    }
  }
  // White semi-transparent fringe ring right outside the pink core
  setPx(5, 7, 255, 255, 255, 110);
  setPx(10, 7, 252, 250, 255, 64);
  setPx(7, 4, 255, 255, 255, 145); // 2px away from pink core

  const origCopy = new Uint8ClampedArray(rgba);
  const repaired = defringePartRgba(rgba, width, height);

  // Must not mutate input buffer
  assert.deepEqual(rgba, origCopy);

  // Halo pixels must adopt the pink core RGB while preserving original alpha verbatim
  for (const [x, y, expectedAlpha] of [
    [5, 7, 110],
    [10, 7, 64],
    [7, 4, 145],
  ] as const) {
    const idx = (y * width + x) * 4;
    assert.equal(repaired[idx], 240);
    assert.equal(repaired[idx + 1], 140);
    assert.equal(repaired[idx + 2], 185);
    assert.equal(repaired[idx + 3], expectedAlpha);
  }

  // Opaque core pixels remain untouched
  const coreIdx = (7 * width + 7) * 4;
  assert.equal(repaired[coreIdx], 240);
  assert.equal(repaired[coreIdx + 1], 140);
  assert.equal(repaired[coreIdx + 2], 185);
  assert.equal(repaired[coreIdx + 3], 255);

  // repairDecomposedParts skips tiny fixtures (<128px)
  const tinyPart: CubismPartSource = { id: 'hair', name: 'Hair', role: 'front_hair', zIndex: 70, rgba };
  const skipped = repairDecomposedParts([tinyPart], width, height);
  assert.equal(skipped[0].rgba, rgba);
});

test('continuous ±45° rig creates independent WarpEyeL, WarpEyeR, WarpMouth with affine-clean geometry and TPS head contour', () => {
  const width = 160;
  const height = 200;
  const lm = normalizeLandmarks(undefined);

  const makeOval = (cxNorm: number, cyNorm: number, rxNorm: number, ryNorm: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    const cx = cxNorm * width;
    const cy = cyNorm * height;
    const rx = rxNorm * width;
    const ry = ryNorm * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const i = (y * width + x) * 4;
          rgba[i] = 245;
          rgba[i + 1] = 210;
          rgba[i + 2] = 205;
          rgba[i + 3] = 255;
        }
      }
    }
    return rgba;
  };

  const headRgba = makeOval(lm.headCenter.x, lm.headCenter.y, lm.faceRadius.rx * 1.15, lm.faceRadius.ry * 1.25);
  const frontHairRgba = makeOval(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 0.45, lm.faceRadius.rx * 1.35, lm.faceRadius.ry * 0.95);
  const contour = extractHeadContour(headRgba, width, height, 24);
  assert.equal(contour.length, 24);
  // Chin is at index 0 (max Y) and moves toward +X first
  const maxY = Math.max(...contour.map((p) => p[1]));
  assert.ok(contour[0][1] >= maxY - 0.015, 'contour[0] must start at chin (max Y)');
  assert.ok(contour[2][0] > contour[0][0], 'contour must travel toward +X first from chin');

  const lockDepth = computeHairLockDepth(frontHairRgba, width, height, 24);
  assert.equal(lockDepth.valid, true);
  assert.ok(lockDepth.at(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 1.3) < 0.15);
  assert.ok(lockDepth.at(lm.headCenter.x, lm.headCenter.y + lm.faceRadius.ry * 0.4) > 0.85);

  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: makeOval(lm.headCenter.x, lm.headCenter.y, 0.2, 0.25) },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: makeOval(0.5, 0.7, 0.2, 0.25) },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: headRgba },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: makeOval(lm.leftEye.x, lm.leftEye.y, 0.04, 0.025) },
    { id: 'eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: makeOval(lm.rightEye.x, lm.rightEye.y, 0.04, 0.025) },
    { id: 'eye_closed', name: 'Closed', role: 'eye_closed', zIndex: 54, rgba: makeOval(lm.headCenter.x, lm.leftEye.y, 0.12, 0.02) },
    { id: 'mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: makeOval(lm.mouth.x, lm.mouth.y, 0.03, 0.015) },
    { id: 'brows', name: 'Brows', role: 'eyebrows', zIndex: 58, rgba: makeOval(lm.headCenter.x, lm.leftBrow.y, 0.12, 0.015) },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: frontHairRgba },
  ];

  const layers = visibleLayers({ name: 'Volumetric45', width, height, landmarks: lm, parts, maxYawDeg: 45 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 45 });

  const warpEyeLIdx = rig.warps.findIndex((w) => w.id === 'WarpEyeL');
  const warpEyeRIdx = rig.warps.findIndex((w) => w.id === 'WarpEyeR');
  const warpBrowLIdx = rig.warps.findIndex((w) => w.id === 'WarpBrowL');
  const warpBrowRIdx = rig.warps.findIndex((w) => w.id === 'WarpBrowR');
  const warpMouthIdx = rig.warps.findIndex((w) => w.id === 'WarpMouth');
  assert.ok(warpEyeLIdx >= 0 && warpEyeRIdx >= 0 && warpBrowLIdx >= 0 && warpBrowRIdx >= 0 && warpMouthIdx >= 0);

  // Verify independent warp parenting for eyes, closed lids, dedicated brow warps (SOP 04), and mouth
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_l'))!.parent, warpEyeLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_r'))!.parent, warpEyeRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_closedR'))!.parent, warpEyeLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_closedL'))!.parent, warpEyeRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eyebrowsR'))!.parent, warpBrowLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eyebrowsL'))!.parent, warpBrowRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_mouth'))!.parent, warpMouthIdx);

  // Verify WarpEyeL, WarpEyeR, WarpMouth are strictly affine (constant step dx/dy, monotonic, non-folded) at all poses
  for (const wIdx of [warpEyeLIdx, warpEyeRIdx, warpMouthIdx]) {
    const warp = rig.warps[wIdx];
    const stride = warp.columns + 1;
    for (let fi = 0; fi < warp.frames.length; fi++) {
      const f = warp.frames[fi];
      const baseDx = f[2] - f[0];
      const baseDy = f[stride * 2 + 1] - f[1];
      assert.ok(baseDx > 0, `${warp.id} frame ${fi} must stay monotonic in X`);
      assert.ok(baseDy > 0, `${warp.id} frame ${fi} must stay monotonic in Y`);
      for (let r = 0; r < warp.rows; r++) {
        for (let c = 0; c < warp.columns; c++) {
          const i00 = (r * stride + c) * 2;
          const i10 = (r * stride + c + 1) * 2;
          const i01 = ((r + 1) * stride + c) * 2;
          const dxX = f[i10] - f[i00];
          const dxY = f[i10 + 1] - f[i00 + 1];
          const dyX = f[i01] - f[i00];
          const dyY = f[i01 + 1] - f[i00 + 1];
          // Positive 2D cell area (non-folded) & exact affine linearity across cells
          const area = dxX * dyY - dxY * dyX;
          assert.ok(area > 0, `${warp.id} frame ${fi} cell (${c},${r}) folded (area=${area})`);
          assert.ok(Math.abs(dxX - baseDx) < 1e-5, `${warp.id} must be pure affine along X`);
          assert.ok(Math.abs(dyY - baseDy) < 1e-5, `${warp.id} must be pure affine along Y`);
        }
      }
    }
  }
});

test('commercial calibration (Aiduo 3.0 standard): ±30° default yaw, strict sY=1.000 on yaw, parallax ladder, asymmetric pitch & multi-pendulum physics', async () => {
  const width = 256;
  const height = 256;
  const lm = normalizeLandmarks();
  const makeOval = (cxNorm: number, cyNorm: number, rxNorm: number, ryNorm: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    const cx = cxNorm * width;
    const cy = cyNorm * height;
    const rx = rxNorm * width;
    const ry = ryNorm * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const i = (y * width + x) * 4;
          rgba[i] = 240;
          rgba[i + 1] = 205;
          rgba[i + 2] = 200;
          rgba[i + 3] = 255;
        }
      }
    }
    return rgba;
  };

  const headRgba = makeOval(lm.headCenter.x, lm.headCenter.y, lm.faceRadius.rx * 1.15, lm.faceRadius.ry * 1.25);
  const frontHairRgba = makeOval(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 0.45, lm.faceRadius.rx * 1.35, lm.faceRadius.ry * 0.95);
  // Add tall left & right ears on back_hair above crown so subparts extracts bunny_ear_l / bunny_ear_r
  const backHairRgba = makeOval(lm.headCenter.x, lm.headCenter.y, 0.2, 0.25);
  const paintEar = (cxNorm: number, cyNorm: number, rxNorm: number, ryNorm: number) => {
    const ear = makeOval(cxNorm, cyNorm, rxNorm, ryNorm);
    for (let i = 0; i < ear.length; i += 4) {
      if (ear[i + 3] > 0) {
        backHairRgba[i] = ear[i];
        backHairRgba[i + 1] = ear[i + 1];
        backHairRgba[i + 2] = ear[i + 2];
        backHairRgba[i + 3] = 255;
      }
    }
  };
  paintEar(lm.headCenter.x - lm.faceRadius.rx * 0.85, lm.headCenter.y - lm.faceRadius.ry * 1.75, 0.045, 0.11);
  paintEar(lm.headCenter.x + lm.faceRadius.rx * 0.85, lm.headCenter.y - lm.faceRadius.ry * 1.75, 0.045, 0.11);
  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: backHairRgba },
    { id: 'back_ear_l', name: 'EarL', role: 'back_hair', zIndex: 11, rgba: makeOval(lm.headCenter.x - lm.faceRadius.rx * 0.85, lm.headCenter.y - lm.faceRadius.ry * 1.6, 0.04, 0.09) },
    { id: 'back_ear_r', name: 'EarR', role: 'back_hair', zIndex: 12, rgba: makeOval(lm.headCenter.x + lm.faceRadius.rx * 0.85, lm.headCenter.y - lm.faceRadius.ry * 1.6, 0.04, 0.09) },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: makeOval(0.5, 0.7, 0.2, 0.25) },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: headRgba },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: makeOval(lm.leftEye.x, lm.leftEye.y, 0.04, 0.025) },
    { id: 'eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: makeOval(lm.rightEye.x, lm.rightEye.y, 0.04, 0.025) },
    { id: 'eye_closed', name: 'Closed', role: 'eye_closed', zIndex: 54, rgba: makeOval(lm.headCenter.x, lm.leftEye.y, 0.12, 0.02) },
    { id: 'mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: makeOval(lm.mouth.x, lm.mouth.y, 0.03, 0.015) },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: frontHairRgba },
  ];

  const model = { name: 'CommercialRigTest', width, height, landmarks: lm, parts };
  const layers = visibleLayers(model, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size);

  // 1. Default commercial portrait yaw keys: [-30, -3, 0, 3, 30]
  const angleX = rig.parameters.find((p) => p.id === 'ParamAngleX')!;
  assert.deepEqual(angleX.keys, [-30, -3, 0, 3, 30]);

  // Helper to evaluate a warp's bounding centroid & height at a given (ax, ay) combo
  const measureWarp = (warpId: string, axTarget: number, ayTarget: number) => {
    const warp = rig.warps.find((w) => w.id === warpId)!;
    assert.ok(warp, `Expected warp ${warpId}`);
    const combos = warp.axes.map((a) => a.keys);
    const strides = combos.map((_, i) =>
      combos.slice(0, i).reduce((acc, ks) => acc * ks.length, 1)
    );
    let fi = 0;
    for (let i = 0; i < warp.axes.length; i++) {
      const id = warp.axes[i].id;
      const target = id === 'ParamAngleX' ? axTarget : id === 'ParamAngleY' ? ayTarget : 0;
      const ki = warp.axes[i].keys.indexOf(target);
      assert.ok(ki >= 0, `${warpId} missing key ${target} on ${id}`);
      fi += ki * strides[i];
    }
    const f = warp.frames[fi];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < f.length; i += 2) {
      if (f[i] < minX) minX = f[i];
      if (f[i] > maxX) maxX = f[i];
      if (f[i + 1] < minY) minY = f[i + 1];
      if (f[i + 1] > maxY) maxY = f[i + 1];
    }
    return { cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, h: maxY - minY, w: maxX - minX };
  };

  // 2. Strict sY === 1.000 on pure yaw (ax = +30, ay = 0) for WarpEyeL, WarpEyeR, WarpMouth
  for (const id of ['WarpEyeL', 'WarpEyeR', 'WarpMouth']) {
    const neutral = measureWarp(id, 0, 0);
    const yaw30 = measureWarp(id, 30, 0);
    const sY = yaw30.h / neutral.h;
    assert.ok(Math.abs(sY - 1) < 1e-4, `${id} must preserve sY=1.000 on pure yaw (got ${sY})`);
  }

  // 3. Commercial horizontal parallax ladder at ax = +30: Mouth > Eyes avg > 0 > Back Hair
  const dxMouth = measureWarp('WarpMouth', 30, 0).cx - measureWarp('WarpMouth', 0, 0).cx;
  const dxEyeL = measureWarp('WarpEyeL', 30, 0).cx - measureWarp('WarpEyeL', 0, 0).cx;
  const dxEyeR = measureWarp('WarpEyeR', 30, 0).cx - measureWarp('WarpEyeR', 0, 0).cx;
  const dxEyeAvg = (dxEyeL + dxEyeR) * 0.5;
  const dxBack = measureWarp('WarpDepthBack', 30, 0).cx - measureWarp('WarpDepthBack', 0, 0).cx;
  assert.ok(dxMouth > dxEyeAvg, `Mouth parallax (${dxMouth}) should exceed eyes avg (${dxEyeAvg})`);
  assert.ok(dxEyeAvg > 0, `Eyes parallax (${dxEyeAvg}) should be positive on +30° yaw`);
  assert.ok(dxBack < 0, `Back hair parallax (${dxBack}) should counter-shift negatively on +30° yaw`);

  // 4. Commercial asymmetric pitch: look-down (ay = -30) must be > 2x stronger than look-up (ay = +30)
  const eyeNeutralY = measureWarp('WarpEyeL', 0, 0).cy;
  const eyeUpDy = Math.abs(measureWarp('WarpEyeL', 0, 30).cy - eyeNeutralY);
  const eyeDownDy = Math.abs(measureWarp('WarpEyeL', 0, -30).cy - eyeNeutralY);
  assert.ok(eyeDownDy > eyeUpDy * 2.0, `Look-down (${eyeDownDy}) must exceed 2x look-up (${eyeUpDy})`);

  // 5. Multi-pendulum commercial physics3.json: HairFrontY, HairBackY, EarL/R (with blink input), EyePhysics
  const encodePng = async (rgba: Uint8ClampedArray<ArrayBuffer>, sizePx: number) => {
    const png = new PNG({ width: sizePx, height: sizePx });
    png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return new Uint8Array(PNG.sync.write(png));
  };
  const vts = await buildVtsPackage(model, encodePng);
  const physicsEntry = vts.zip.file(`${vts.modelId}/${vts.modelId}.physics3.json`);
  assert.ok(physicsEntry, 'Expected physics3.json in VTS package');
  const physics = JSON.parse(await physicsEntry.async('string'));
  const settings = physics.PhysicsSettings as Array<{
    Id: string;
    Input: Array<{ Source: { Id: string } }>;
    Output: Array<{ Destination: { Id: string } }>;
    Vertices: unknown[];
  }>;
  const byDest = (paramId: string) =>
    settings.find((s) => s.Output.some((o) => o.Destination.Id === paramId));

  assert.ok(byDest('ParamHairFrontY'), 'Expected vertical front-hair physics setting');
  assert.ok(byDest('ParamHairBackY'), 'Expected vertical back-hair physics setting');
  const earL = byDest('ParamEarL');
  const earR = byDest('ParamEarR');
  assert.ok(earL && earR, 'Expected independent EarL and EarR physics settings');
  assert.ok(
    earL.Input.some((inp) => inp.Source.Id === 'ParamEyeLOpen'),
    'EarL physics must react to ParamEyeLOpen blink input'
  );
  assert.ok(
    earR.Input.some((inp) => inp.Source.Id === 'ParamEyeROpen'),
    'EarR physics must react to ParamEyeROpen blink input'
  );
  const eyePhys = byDest('ParamEyePhysics');
  assert.ok(eyePhys, 'Expected glossy eye jiggle physics setting (ParamEyePhysics)');
  assert.ok(eyePhys.Vertices.length >= 6, 'Commercial eye physics should use multi-vertex pendulum');
});

test('commercial object-based splitting, Cubism Multiply (0x06) shadows, zero-stretch hair crown/headpiece, and neck plug', async () => {
  const width = 256;
  const height = 256;
  const lm = normalizeLandmarks();
  const makeOval = (cxNorm: number, cyNorm: number, rxNorm: number, ryNorm: number, r = 245, g = 190, b = 220) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    const cx = cxNorm * width;
    const cy = cyNorm * height;
    const rx = rxNorm * width;
    const ry = ryNorm * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const i = (y * width + x) * 4;
          rgba[i] = r;
          rgba[i + 1] = g;
          rgba[i + 2] = b;
          rgba[i + 3] = 255;
        }
      }
    }
    return rgba;
  };

  // Paint a synthetic portrait front_hair with a crisp white forehead bow + dark eye with bright catchlight dot
  const frontHairRgba = makeOval(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 0.45, lm.faceRadius.rx * 1.25, lm.faceRadius.ry * 1.15, 250, 200, 230);
  // Paint white forehead headband across upper forehead
  const bowY0 = Math.round((lm.headCenter.y - lm.faceRadius.ry * 1.15) * height);
  const bowY1 = Math.round((lm.headCenter.y - lm.faceRadius.ry * 0.92) * height);
  const bowX0 = Math.round((lm.headCenter.x - lm.faceRadius.rx * 0.55) * width);
  const bowX1 = Math.round((lm.headCenter.x + lm.faceRadius.rx * 0.55) * width);
  for (let y = bowY0; y <= bowY1; y++) {
    for (let x = bowX0; x <= bowX1; x++) {
      const i = (y * width + x) * 4;
      frontHairRgba[i] = 252;
      frontHairRgba[i + 1] = 252;
      frontHairRgba[i + 2] = 252;
      frontHairRgba[i + 3] = 255;
    }
  }
  // Paint colored iris with a crisp bright white floating outer catchlight dot
  const eyeLRgba = makeOval(lm.leftEye.x, lm.leftEye.y, 0.055, 0.045, 220, 70, 120);
  const hlCx = Math.round(lm.leftEye.x * width) - 2;
  const hlCy = Math.round(lm.leftEye.y * height) - 2;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const i = ((hlCy + dy) * width + (hlCx + dx)) * 4;
      eyeLRgba[i] = 255;
      eyeLRgba[i + 1] = 255;
      eyeLRgba[i + 2] = 255;
      eyeLRgba[i + 3] = 255;
    }
  }

  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: makeOval(lm.headCenter.x, lm.headCenter.y, 0.2, 0.25, 240, 185, 215) },
    { id: 'neck', name: 'Neck', role: 'neck', zIndex: 22, rgba: makeOval(lm.headPivot.x, lm.headPivot.y, 0.05, 0.12, 250, 225, 215) },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: makeOval(0.5, 0.72, 0.2, 0.22, 240, 240, 248) },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: makeOval(lm.headCenter.x, lm.headCenter.y, lm.faceRadius.rx * 1.1, lm.faceRadius.ry * 1.2, 252, 232, 226) },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: eyeLRgba },
    { id: 'eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: makeOval(lm.rightEye.x, lm.rightEye.y, 0.055, 0.045, 220, 170, 60) },
    { id: 'mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: makeOval(lm.mouth.x, lm.mouth.y, 0.03, 0.015, 200, 100, 110) },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: frontHairRgba },
  ];

  const encodePng = async (rgba: Uint8ClampedArray<ArrayBuffer>, sizePx: number) => {
    const png = new PNG({ width: sizePx, height: sizePx });
    png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return new Uint8Array(PNG.sync.write(png));
  };
  const vts = await buildVtsPackage({ name: 'CommercialObjectsTest', width, height, landmarks: lm, parts }, encodePng);
  const mocEntry = vts.zip.file(`${vts.modelId}/${vts.modelId}.moc3`)!;
  assert.ok(mocEntry, 'Expected .moc3 in VTS package');
  const mocBuf = Buffer.from(await mocEntry.async('uint8array'));

  // Verify Cubism MOC3 section 42 (drawFlags): hair_cast_shadow MUST have 0x06 (Multiply/乘算 + DoubleSided)!
  const sec = (i: number) => mocBuf.readUInt32LE(64 + i * 4);
  const nMesh = mocBuf.readInt32LE(sec(0) + 4 * 4);
  const str64 = (s: number, idx: number) => {
    const a = sec(s) + idx * 64;
    let b = a;
    while (b < a + 64 && mocBuf[b] !== 0) b++;
    return mocBuf.toString('utf8', a, b);
  };
  const meshIds = Array.from({ length: nMesh }, (_, m) => str64(33, m));
  const meshFlags = Array.from({ length: nMesh }, (_, m) => mocBuf.readUInt8(sec(42) + m));

  const shadowIdx = meshIds.findIndex((id) => id.includes('hair_cast_shadow'));
  assert.ok(shadowIdx >= 0, 'Expected synthesized front_hair cast shadow mesh');
  assert.equal(meshFlags[shadowIdx], 0x06, 'Cast shadow must use Cubism Multiply (乘算 = 0x06) drawFlag');

  // Verify discrete objects were extracted: hair_crown, side_hair_l/r, headpiece, floating eye_highlight_outer_l, and WarpNeck
  assert.ok(meshIds.some((id) => id.includes('hair_crown')), 'Expected locked hair_crown object');
  assert.ok(meshIds.some((id) => id.includes('side_hair_l')), 'Expected lineart-traced side_hair_l object');
  assert.ok(meshIds.some((id) => id.includes('headpiece')), 'Expected discrete headpiece (bow) object');
  assert.ok(meshIds.some((id) => id.includes('eye_highlight_outer_l')), 'Expected floating outer eye highlight object');
  assert.ok(meshIds.some((id) => id.includes('_neck')), 'Expected seam-filling neck plug mesh');
});

test('native VTS toggle parameters generate Cubism exp3.json expressions, cdi3 toggle group, and mutual-exclusion opacity', async () => {
  const width = 128;
  const height = 128;
  const lm = normalizeLandmarks();
  const solid = (r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 40; y < 88; y++) {
      for (let x = 40; x < 88; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: solid(220, 220, 240), followHead: 0 },
    { id: 'cloak', name: 'Cloak', role: 'outfit_outer', zIndex: 31, rgba: solid(90, 70, 120), followHead: 0, toggleParam: 'ParamToggleCloak', toggleLabel: '魔女斗篷', toggleDefault: 0 },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: solid(255, 230, 220), followHead: 1 },
    { id: 'mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: solid(210, 110, 120), followHead: 1, hideOnToggleParams: ['ParamExprSmug'] },
    { id: 'smug_expr_mouth', name: 'SmugMouth', role: 'custom', zIndex: 59, rgba: solid(240, 200, 200), followHead: 1, toggleParam: 'ParamExprSmug', toggleLabel: '嘲笑表情', toggleDefault: 0 },
  ];
  const encodePng = async (rgba: Uint8ClampedArray<ArrayBuffer>, sizePx: number) => {
    const png = new PNG({ width: sizePx, height: sizePx });
    png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return new Uint8Array(PNG.sync.write(png));
  };
  const vts = await buildVtsPackage({ name: 'ToggleExprTest', width, height, landmarks: lm, parts }, encodePng);
  const model3 = JSON.parse(await vts.zip.file(`${vts.modelId}/${vts.modelId}.model3.json`)!.async('string'));
  const cdi3 = JSON.parse(await vts.zip.file(`${vts.modelId}/${vts.modelId}.cdi3.json`)!.async('string'));

  assert.equal(model3.FileReferences.Expressions.length, 2, 'Expected 2 generated VTS expressions');
  assert.deepEqual(
    model3.FileReferences.Expressions.map((e: { Name: string }) => e.Name),
    ['魔女斗篷', '嘲笑表情']
  );
  const cloakExp = JSON.parse(await vts.zip.file(`${vts.modelId}/expressions/ParamToggleCloak.exp3.json`)!.async('string'));
  assert.equal(cloakExp.Type, 'Live2D Expression');
  assert.equal(cloakExp.Parameters[0].Id, 'ParamToggleCloak');
  assert.equal(cloakExp.Parameters[0].Value, 1);
  assert.ok(
    cdi3.Parameters.some((p: { Id: string; Name: string }) => p.Id === 'ParamToggleCloak' && p.Name === '魔女斗篷'),
    'Expected toggle display name in cdi3.json'
  );
});

test('3D Body XYZ supports deep forward lean Y=-15, multi-layer body depth warps, rigid-soft separation, and physicsWeight scaling', () => {
  const width = 160;
  const height = 200;
  const lm = normalizeLandmarks();
  const rect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = Math.floor(y0 * height); y < Math.ceil(y1 * height); y++) {
      for (let x = Math.floor(x0 * width); x < Math.ceil(x1 * width); x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'back_collar', name: 'BackCollar', role: 'skirt_back', zIndex: 18, rgba: rect(0.36, 0.30, 0.64, 0.45, 90, 90, 120), followHead: 0, physicsWeight: 0 },
    { id: 'arm_l', name: 'ArmL', role: 'arm_l', zIndex: 20, rgba: rect(0.28, 0.34, 0.40, 0.64, 240, 210, 200), followHead: 0 },
    { id: 'arm_r', name: 'ArmR', role: 'arm_r', zIndex: 21, rgba: rect(0.60, 0.34, 0.72, 0.64, 240, 210, 200), followHead: 0 },
    { id: 'base', name: 'BodyBase', role: 'body_base', zIndex: 23, rgba: rect(0.38, 0.32, 0.62, 0.88, 245, 220, 210), followHead: 0 },
    { id: 'skirt', name: 'Skirt', role: 'skirt_front', zIndex: 25, rgba: rect(0.32, 0.50, 0.68, 0.74, 100, 110, 160), followHead: 0, physicsWeight: 0.7 },
    { id: 'bodice', name: 'Bodice', role: 'outfit_inner', zIndex: 26, rgba: rect(0.39, 0.34, 0.61, 0.54, 70, 75, 110), followHead: 0 },
    { id: 'waist_bow', name: 'WaistBow', role: 'accessory', zIndex: 28, rgba: rect(0.48, 0.49, 0.60, 0.56, 140, 100, 180), followHead: 0, rigid: true },
    { id: 'shawl', name: 'Shawl', role: 'outfit_outer', zIndex: 29, rgba: rect(0.34, 0.31, 0.66, 0.46, 80, 85, 130), followHead: 0 },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: rect(0.40, 0.14, 0.60, 0.32, 252, 232, 224), followHead: 1 },
  ];
  const layers = visibleLayers({ name: 'BodyXYZ3D', width, height, landmarks: lm, parts }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size);

  // 1. ParamBodyAngleY supports full deep forward lean [-15, -10, 0, 10]
  const bodyY = rig.parameters.find((p) => p.id === 'ParamBodyAngleY')!;
  assert.deepEqual(bodyY.keys, [-15, -10, 0, 10]);

  // 2. All 2.5D body child warps and rigid torso accent warp are created
  const warpIds = new Set(rig.warps.map((w) => w.id));
  for (const expected of ['WarpBody', 'WarpBodyBack', 'WarpBodyArmL', 'WarpBodyArmR', 'WarpBodyChest', 'WarpBodyOuter', 'WarpBodySkirt', 'WarpBodyRigid0']) {
    assert.ok(warpIds.has(expected), `Expected warp ${expected} to be present`);
  }

  // 3. Back collar with physicsWeight=0 has NO runaway ParamHairBack sway binding
  const backCollarMesh = rig.meshes.find((m) => m.id.includes('skirt_back'))!;
  assert.equal(backCollarMesh.axes.length, 0, 'Zero-physicsWeight back collar should not sway with ParamHairBack');

  // 4. Rigid waist bow binds to WarpBodyRigid0 with zero hair sway and stays strictly affine (collinear grid rows!)
  const bowMesh = rig.meshes.find((m) => m.id.includes('accessory'))!;
  assert.equal(rig.warps[bowMesh.parent].id, 'WarpBodyRigid0');
  assert.equal(bowMesh.axes.length, 0, 'Rigid torso accent must not wiggle with ParamHairFront');
  const rigidWarp = rig.warps[bowMesh.parent];
  // Check collinearity on the worst-case frame (X=-10, Y=-15, Z=+10, Breath=0):
  // indices in combinations([X, Y, Z, Breath]): X=0 (-10), Y=0 (-15), Z=2 (+10), Breath=0 -> 0 + 0*3 + 2*12 = 24
  const worstFrame = rigidWarp.frames[24];
  const cols = rigidWarp.columns + 1;
  const midR = Math.floor(rigidWarp.rows / 2);
  const midC = Math.floor(rigidWarp.columns / 2);
  const endC = rigidWarp.columns;
  const p0 = [worstFrame[(midR * cols + 0) * 2], worstFrame[(midR * cols + 0) * 2 + 1]];
  const pMid = [worstFrame[(midR * cols + midC) * 2], worstFrame[(midR * cols + midC) * 2 + 1]];
  const pEnd = [worstFrame[(midR * cols + endC) * 2], worstFrame[(midR * cols + endC) * 2 + 1]];
  const midErr = Math.hypot(pMid[0] - (p0[0] + pEnd[0]) * 0.5, pMid[1] - (p0[1] + pEnd[1]) * 0.5);
  assert.ok(midErr < 1e-5, `Rigid torso accent must remain strictly straight/non-wavy (err=${midErr})`);

  // 5. Deep forward lean Y=-15 drops shoulders measurably deeper than Y=-10
  const bodyWarp = rig.warps[0];
  const sampleShoulderY = (frameIdx: number) => {
    const r = Math.round(bodyWarp.rows * 0.35);
    const c = Math.round(bodyWarp.columns * 0.5);
    return bodyWarp.frames[frameIdx][(r * (bodyWarp.columns + 1) + c) * 2 + 1];
  };
  // X=0 (idx 1), Z=0 (idx 1), Breath=0 (idx 0): frame = 1 + yIdx*3 + 1*12
  const yAtMinus15 = sampleShoulderY(1 + 0 * 3 + 12);
  const yAtMinus10 = sampleShoulderY(1 + 1 * 3 + 12);
  const yAtZero = sampleShoulderY(1 + 2 * 3 + 12);
  assert.ok(yAtMinus15 > yAtMinus10 && yAtMinus10 > yAtZero, `Expected monotonic forward lean drop: Y=-15 (${yAtMinus15}) > Y=-10 (${yAtMinus10}) > Y=0 (${yAtZero})`);
});

test('browser commercial PSD importer auto-classifies roles, rigid accents, multiply shadows, toggles, and landmarks', async () => {
  const width = 120;
  const height = 160;
  const box = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };
  const psdBytes = buildGroupedPsd({
    width,
    height,
    nodes: [
      {
        name: '全身',
        children: [
          {
            name: '躯干',
            children: [
              { name: '左臂', rgba: box(24, 62, 42, 112, 248, 222, 212) },
              { name: '右臂', rgba: box(78, 62, 96, 112, 248, 222, 212) },
              { name: '脖子', rgba: box(52, 46, 68, 62, 250, 226, 216) },
              { name: '躯干', rgba: box(42, 58, 78, 148, 248, 222, 212) },
            ],
          },
          {
            name: '下层服装',
            children: [
              { name: '裙子', rgba: box(32, 92, 88, 134, 100, 110, 170) },
              { name: '胸部', rgba: box(42, 60, 78, 96, 70, 75, 115) },
              { name: '腰间蝴蝶结', rgba: box(62, 88, 78, 100, 160, 100, 190) },
            ],
          },
          { name: '斗篷', rgba: box(26, 56, 94, 104, 85, 70, 125), hidden: true },
          {
            name: '头',
            children: [
              { name: '脸', rgba: box(44, 20, 76, 50, 252, 232, 224) },
              { name: '前发阴影', rgba: box(46, 22, 74, 34, 180, 150, 165) },
              { name: '刘海', rgba: box(42, 14, 78, 36, 245, 175, 210) },
            ],
          },
        ],
      },
    ],
  });

  const model = await importPsdToAvatarModel(psdBytes, 'TestWitch.psd', {
    encodeRgbaUrl: async () => 'data:image/png;base64,AA==',
  });

  assert.equal(model.name, 'TestWitch');
  assert.ok(model.parts.some((p) => p.role === 'neck'), 'Expected neck layer');
  assert.ok(model.parts.some((p) => p.role === 'arm_l'), 'Expected arm_l layer');
  assert.ok(model.parts.some((p) => p.role === 'outfit_inner'), 'Expected bodice/outfit_inner layer');
  assert.ok(model.parts.some((p) => p.role === 'skirt_front'), 'Expected skirt_front layer');
  assert.ok(model.parts.some((p) => p.rigid === true), 'Expected rigid torso bow accent');
  assert.ok(model.parts.some((p) => p.blendMode === 'multiply'), 'Expected multiply hair cast shadow');
  assert.ok(
    model.parts.some((p) => p.toggleParam === 'ParamToggleCloak' && p.toggleLabel === '斗篷'),
    'Expected hidden cloak auto-classified as VTS toggle'
  );
  assert.ok(Math.abs(model.landmarks.headCenter.x - 0.5) < 0.05, 'Expected auto-measured face center near 0.5');
});

test('browser QA audit sheet compiles RuntimeRig, checks 144 extreme Body XYZ combos with zero flips, and renders 3 sheets', () => {
  const width = 128;
  const height = 160;
  const lm = normalizeLandmarks();
  const rect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = Math.floor(y0 * height); y < Math.ceil(y1 * height); y++) {
      for (let x = Math.floor(x0 * width); x < Math.ceil(x1 * width); x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };
  const report = generateRigQaAudit({
    name: 'BrowserQATest',
    width,
    height,
    landmarks: lm,
    parts: [
      { id: 'body_base', name: 'Body', role: 'body_base', zIndex: 23, rgba: rect(0.36, 0.34, 0.64, 0.88, 240, 215, 205), followHead: 0 },
      { id: 'skirt', name: 'Skirt', role: 'skirt_front', zIndex: 25, rgba: rect(0.30, 0.50, 0.70, 0.74, 100, 120, 175), followHead: 0, physicsWeight: 0.65 },
      { id: 'bodice', name: 'Bodice', role: 'outfit_inner', zIndex: 26, rgba: rect(0.38, 0.36, 0.62, 0.54, 70, 75, 115), followHead: 0 },
      { id: 'bow', name: 'Bow', role: 'accessory', zIndex: 28, rgba: rect(0.48, 0.49, 0.58, 0.55, 165, 95, 190), followHead: 0, rigid: true },
      { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: rect(0.40, 0.14, 0.60, 0.32, 252, 232, 224), followHead: 1 },
    ],
  });

  assert.equal(report.stats.combosChecked, 144);
  assert.equal(report.stats.flippedTriangles, 0);
  assert.ok(report.stats.maxLegHorizDriftPx <= 0.5, `Expected grounded legs (<0.5px drift), got ${report.stats.maxLegHorizDriftPx}`);
  assert.ok(report.stats.maxShoulderSlipPx <= 1.0, `Expected coherent shoulder seam (<1px slip), got ${report.stats.maxShoulderSlipPx}`);
  assert.deepEqual(report.stats.bodyYKeys, [-15, -10, 0, 10]);
  assert.equal(report.stats.rigidWarpCount, 1);
  assert.equal(report.grid12.rgba.length, report.grid12.width * report.grid12.height * 4);
  assert.equal(report.seamZoom.rgba.length, report.seamZoom.width * report.seamZoom.height * 4);
  assert.equal(report.head4Angle.rgba.length, report.head4Angle.width * report.head4Angle.height * 4);
});

test('FK skeletal limb & ribcage hierarchy keeps all 8 limb bones 100% rigid (<0.05% strain) and joints welded across extreme Body XYZ', async () => {
  const width = 160;
  const height = 200;
  const box = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };

  // Build commercial nested PSD with segmented arms (UpperArm -> Forearm -> Hand + fingers) and legs + shoes
  const psdBytes = buildGroupedPsd({
    width,
    height,
    nodes: [
      {
        name: '全身',
        children: [
          {
            name: '躯干',
            children: [
              { name: '屁股', rgba: box(68, 86, 92, 102, 245, 218, 208) },
              {
                name: '双腿',
                children: [
                  { name: '右腿', rgba: box(82, 86, 98, 170, 248, 222, 212) },
                  { name: '左腿', rgba: box(62, 86, 78, 170, 248, 222, 212) },
                ],
              },
              {
                name: '左臂',
                children: [
                  { name: '食指下', rgba: box(50, 92, 55, 98, 245, 215, 205) },
                  { name: '大拇指', rgba: box(52, 88, 58, 97, 247, 218, 208) },
                  {
                    name: '左手',
                    children: [
                      { name: '左大臂', rgba: box(60, 48, 72, 74, 248, 222, 212) },
                      { name: '左小臂', rgba: box(54, 70, 66, 92, 248, 222, 212) },
                      { name: '左手', rgba: box(48, 88, 60, 99, 250, 226, 216) },
                    ],
                  },
                ],
              },
              {
                name: '右臂',
                children: [
                  { name: '右大臂', rgba: box(88, 48, 100, 74, 248, 222, 212) },
                  { name: '右小臂', rgba: box(94, 70, 106, 92, 248, 222, 212) },
                  { name: '右手', rgba: box(100, 88, 112, 99, 250, 226, 216) },
                ],
              },
              { name: '肩膀', rgba: box(68, 46, 92, 70, 250, 224, 214) },
              { name: '肚子', rgba: box(68, 66, 92, 90, 250, 224, 214) },
              { name: '胯', rgba: box(66, 84, 94, 100, 250, 224, 214) },
              { name: '脖子', rgba: box(74, 38, 86, 49, 250, 226, 216) },
            ],
          },
          {
            name: '下层服装',
            children: [
              { name: '右鞋', rgba: box(83, 156, 97, 176, 60, 58, 85) },
              { name: '左鞋', rgba: box(63, 156, 77, 176, 60, 58, 85) },
              { name: '胸部', rgba: box(68, 52, 92, 74, 75, 80, 120) },
            ],
          },
          {
            name: '头',
            children: [
              { name: '脸', rgba: box(64, 16, 96, 42, 252, 232, 224) },
              { name: '刘海', rgba: box(62, 12, 98, 28, 245, 175, 210) },
            ],
          },
        ],
      },
    ],
  });

  const rawbuffers = new Map<string, Uint8ClampedArray>();
  let seq = 0;
  const model = await importPsdToAvatarModel(psdBytes, 'FkSkeleton.psd', {
    encodeRgbaUrl: async (rgba) => {
      const k = `mem://${seq++}`;
      rawbuffers.set(k, new Uint8ClampedArray(rgba));
      return k;
    },
  });

  // Verify discrete FK limb bone extraction & draw order
  const upperL = model.parts.find((p) => p.role === 'arm_upper_l');
  const foreL = model.parts.find((p) => p.role === 'arm_forearm_l');
  const handL = model.parts.find((p) => p.role === 'hand_l');
  const legL = model.parts.find((p) => p.role === 'leg_l');
  const legR = model.parts.find((p) => p.role === 'leg_r');
  assert.ok(upperL && foreL && handL && legL && legR, 'Expected discrete segmented FK limb bone parts');
  assert.ok(
    upperL.zIndex < foreL.zIndex && foreL.zIndex < handL.zIndex,
    `Expected UpperArm (${upperL.zIndex}) < Forearm (${foreL.zIndex}) < Hand (${handL.zIndex})`
  );

  // Compile full RuntimeRig and verify 100% rigid limb bones (<0.05% strain) & 8 skeletal limb warps
  const report = generateRigQaAudit({
    name: model.name,
    width: model.width,
    height: model.height,
    landmarks: model.landmarks,
    parts: model.parts.map((p) => ({
      id: p.id,
      name: p.name,
      role: p.role,
      zIndex: p.zIndex,
      rgba: rawbuffers.get(p.imageUrl)!,
      followHead: p.followHead,
      physicsWeight: p.physicsWeight,
      pivot: p.pivot,
      rigid: p.rigid,
      blendMode: p.blendMode,
    })),
  });

  assert.equal(report.stats.limbBoneCount, 8, 'Expected 8 root FK limb bone warps (L/R UpperArm, Forearm, Hand, Leg)');
  assert.equal(report.stats.flippedTriangles, 0);
  assert.equal(report.stats.maxLegHorizDriftPx, 0, 'Expected 0.00px horizontal drift on rigid leg bones');
  assert.ok(
    report.stats.maxLimbStrainPct < 0.05,
    `Expected 100% rigid Euclidean limb bones (<0.05% edge strain), got ${report.stats.maxLimbStrainPct}%`
  );
});

test('SOP 01-02: eyeballs never vertically squash on blink, eyelid/lip strokes preserve 100% thickness, smile-eye arches upward, and atlas bleeds straight-alpha RGB borders', () => {
  const width = 200;
  const height = 240;
  const lm = normalizeLandmarks({
    headCenter: { x: 0.5, y: 0.35 },
    headPivot: { x: 0.5, y: 0.52 },
    faceRadius: { rx: 0.16, ry: 0.15 },
    leftEye: { x: 0.42, y: 0.35, w: 0.09, h: 0.06 },
    rightEye: { x: 0.58, y: 0.35, w: 0.09, h: 0.06 },
    mouth: { x: 0.5, y: 0.44, w: 0.07, h: 0.03 },
  });
  const rect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };

  const parts: CubismPartSource[] = [
    { id: 'face', name: '脸', role: 'head_base', zIndex: 10, rgba: rect(68, 52, 132, 122, 253, 236, 228), followHead: 1 },
    { id: 'scl_l', name: '左眼白', role: 'eye_sclera_l', zIndex: 20, rgba: rect(75, 78, 93, 90, 250, 248, 250), followHead: 1 },
    { id: 'iris_l', name: '左虹膜', role: 'eye_iris_l', zIndex: 21, rgba: rect(78, 79, 90, 89, 210, 65, 95), followHead: 1 },
    { id: 'lash_l', name: '左睫毛', role: 'eye_lash_l', zIndex: 22, rgba: rect(74, 76, 94, 80, 42, 30, 38), followHead: 1 },
    { id: 'hl_l', name: '左外高光', role: 'eye_highlight_outer_l', zIndex: 23, rgba: rect(80, 78, 84, 82, 255, 255, 255), followHead: 1 },
    { id: 'lash_r', name: '右睫毛', role: 'eye_lash_r', zIndex: 24, rgba: rect(106, 76, 126, 80, 42, 30, 38), followHead: 1 },
    { id: 'cav', name: '口腔', role: 'mouth_cavity', zIndex: 30, rgba: rect(93, 102, 107, 110, 145, 55, 70), followHead: 1 },
    { id: 'lip_u', name: '上唇', role: 'mouth_lip_upper', zIndex: 31, rgba: rect(92, 101, 108, 104, 175, 85, 95), followHead: 1 },
    { id: 'lip_d', name: '下唇', role: 'mouth_lip_lower', zIndex: 32, rgba: rect(93, 107, 107, 110, 215, 125, 132), followHead: 1 },
  ];

  const layers = visibleLayers({ name: 'SopEyeMouth', width, height, landmarks: lm, parts }, lm);
  const { tiles, size } = packAtlas(layers);
  const atlasPage = drawAtlasPage(tiles, 0, size, width);

  // 1) Verify 3px straight-alpha RGB bleeding into alpha===0 border texels around lip_u tile (eliminates dotted dark halo!)
  const lipTile = tiles.find((t) => t.layer.part.role === 'mouth_lip_upper')!;
  const borderIdx = ((lipTile.y - 1) * size + (lipTile.x + 2)) * 4;
  assert.equal(atlasPage[borderIdx + 3], 0, 'Bleed border texel must remain strictly alpha === 0');
  assert.ok(
    atlasPage[borderIdx] > 140 && atlasPage[borderIdx + 1] > 60,
    `Expected straight-alpha RGB bled into transparent border texel, got rgba(${atlasPage[borderIdx]},${atlasPage[borderIdx + 1]},${atlasPage[borderIdx + 2]},${atlasPage[borderIdx + 3]})`
  );

  const rig = buildRuntimeRig(width, height, lm, tiles, size);
  assert.ok(rig.parameters.some((p) => p.id === 'ParamEyeLSmile'), 'Expected ParamEyeLSmile');
  assert.ok(rig.parameters.some((p) => p.id === 'ParamEyeRSmile'), 'Expected ParamEyeRSmile');

  // 2) Verify eyeball (`eye_iris_l`) keeps exact vertical span (0% compression!) between Open=1 and Blink=0.1
  const irisMesh = rig.meshes.find((m) => m.id.includes('eye_iris_l'))!;
  const openIdx = irisMesh.axes[0].keys.indexOf(1);
  const halfIdx = irisMesh.axes[0].keys.indexOf(0.55);
  const spanY = (frame: Float32Array) => {
    let minY = Infinity, maxY = -Infinity;
    for (let i = 1; i < frame.length; i += 2) {
      if (frame[i] < minY) minY = frame[i];
      if (frame[i] > maxY) maxY = frame[i];
    }
    return maxY - minY;
  };
  const irisSpanOpen = spanY(irisMesh.frames[openIdx]);
  const irisSpanHalf = spanY(irisMesh.frames[halfIdx]);
  assert.ok(
    Math.abs(irisSpanHalf - irisSpanOpen) < 1e-6,
    `Eyeball must NEVER compress vertically on blink: openSpan=${irisSpanOpen}, halfSpan=${irisSpanHalf}`
  );

  // 3) Verify upper eyelash preserves stroke thickness on close and arches HIGHER (smaller Y) on smile=1 (⌒) vs smile=0 (︶)
  const lashMesh = rig.meshes.find((m) => m.id.includes('eye_lash_l'))!;
  // axes on lash_l: [ParamEyeROpen (5 keys), ParamEyeRSmile (2 keys)] -> calmClose = idx 0, calmOpen = idx 4, smileClose = idx 5
  const lashCalmClose = lashMesh.frames[0];
  const lashCalmOpen = lashMesh.frames[4];
  const lashSmileClose = lashMesh.frames[5];
  // Measure vertical stroke thickness at center X (minY..maxY among vertices near center X = 84/200 = 0.42)
  const centerThicknessY = (frame: Float32Array) => {
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < frame.length; i += 2) {
      if (Math.abs(frame[i] - 0.42) < 0.012) {
        if (frame[i + 1] < minY) minY = frame[i + 1];
        if (frame[i + 1] > maxY) maxY = frame[i + 1];
      }
    }
    return { h: maxY - minY, midY: (minY + maxY) * 0.5 };
  };
  const openStroke = centerThicknessY(lashCalmOpen);
  const calmCloseStroke = centerThicknessY(lashCalmClose);
  const smileCloseStroke = centerThicknessY(lashSmileClose);
  assert.ok(
    Math.abs(calmCloseStroke.h - openStroke.h) < 5e-4,
    `Upper eyelash stroke must not thin/compress on close: open=${openStroke.h}, close=${calmCloseStroke.h}`
  );
  assert.ok(
    smileCloseStroke.midY < calmCloseStroke.midY - 0.008,
    'Smile-eye close (⌒) center must arch significantly above calm close (︶)'
  );

  // 4) Verify upper lip line (`mouth_lip_upper`) preserves 100% vertical stroke thickness when closed (`MouthOpenY=0`)
  const lipMesh = rig.meshes.find((m) => m.id.includes('mouth_lip_upper'))!;
  // axes: [ParamMouthOpenY (5 keys), ParamMouthForm (3 keys)], neutral form = key index 1 -> frameOffset = 5 * 1
  const lipClosedFrame = lipMesh.frames[5];
  const lipOpenFrame = lipMesh.frames[5 + 4];
  assert.ok(
    Math.abs(spanY(lipClosedFrame) - spanY(lipOpenFrame)) < 0.004,
    `Upper lip stroke must preserve thickness when closed (no sub-pixel squash): closed=${spanY(lipClosedFrame)}, open=${spanY(lipOpenFrame)}`
  );
});

test('SOP 03-07: FaceOutlineXY pitch, 3-layer eyeball warps, independent brows, per-strand bangs, dual hairpin split, and far side-hair DrawOrder retreat', () => {
  const width = 200;
  const height = 260;
  const lm = normalizeLandmarks({
    headCenter: { x: 0.5, y: 0.30 },
    headPivot: { x: 0.5, y: 0.44 },
    faceRadius: { rx: 0.14, ry: 0.12 },
    leftEye: { x: 0.43, y: 0.30, w: 0.07, h: 0.05 },
    rightEye: { x: 0.57, y: 0.30, w: 0.07, h: 0.05 },
    mouth: { x: 0.5, y: 0.38, w: 0.05, h: 0.025 },
    bustCenter: { x: 0.5, y: 0.58, w: 0.24, h: 0.16 },
  });
  const ellipse = (cx: number, cy: number, rx: number, ry: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) {
          const i = (y * width + x) * 4;
          rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
        }
      }
    }
    return rgba;
  };
  const dualPin = new Uint8ClampedArray(width * height * 4);
  for (let y = 66; y < 74; y++) {
    for (let x = 68; x < 78; x++) {
      const i = (y * width + x) * 4;
      dualPin[i] = 140; dualPin[i + 1] = 60; dualPin[i + 2] = 160; dualPin[i + 3] = 255;
    }
    for (let x = 122; x < 132; x++) {
      const i = (y * width + x) * 4;
      dualPin[i] = 140; dualPin[i + 1] = 60; dualPin[i + 2] = 160; dualPin[i + 3] = 255;
    }
  }
  const browsRgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 64; y < 67; y++) {
    for (let x = 78; x < 92; x++) { const i = (y * width + x) * 4; browsRgba[i] = 80; browsRgba[i + 3] = 255; }
    for (let x = 108; x < 122; x++) { const i = (y * width + x) * 4; browsRgba[i] = 80; browsRgba[i + 3] = 255; }
  }

  const parts: CubismPartSource[] = [
    { id: 'back_long', name: '长后发', role: 'back_hair', zIndex: 10, rgba: ellipse(100, 145, 42, 95, 240, 180, 210), followHead: 0.9 },
    { id: 'body', name: '身体', role: 'body_base', zIndex: 20, rgba: ellipse(100, 165, 30, 55, 250, 230, 222), followHead: 0 },
    { id: 'face', name: '脸底', role: 'head_base', zIndex: 40, rgba: ellipse(100, 78, 28, 31, 254, 236, 228), followHead: 1 },
    { id: 'scl_l', name: '左眼白', role: 'eye_sclera_l', zIndex: 48, rgba: ellipse(86, 78, 7, 5, 252, 250, 252), followHead: 1 },
    { id: 'iris_l', name: '左虹膜', role: 'eye_iris_l', zIndex: 50, rgba: ellipse(86, 78, 5, 5, 200, 60, 90), followHead: 1 },
    { id: 'hl_l', name: '左高光', role: 'eye_highlight_outer_l', zIndex: 53, rgba: ellipse(84, 76, 2, 2, 255, 255, 255), followHead: 1 },
    { id: 'scl_r', name: '右眼白', role: 'eye_sclera_r', zIndex: 49, rgba: ellipse(114, 78, 7, 5, 252, 250, 252), followHead: 1 },
    { id: 'iris_r', name: '右虹膜', role: 'eye_iris_r', zIndex: 51, rgba: ellipse(114, 78, 5, 5, 220, 175, 55), followHead: 1 },
    { id: 'hl_r', name: '右高光', role: 'eye_highlight_outer_r', zIndex: 54, rgba: ellipse(112, 76, 2, 2, 255, 255, 255), followHead: 1 },
    { id: 'brows', name: '眉毛', role: 'eyebrows', zIndex: 55, rgba: browsRgba, followHead: 1 },
    { id: 'side_l', name: '左侧发', role: 'side_hair_l', zIndex: 66, rgba: ellipse(70, 95, 8, 36, 245, 185, 214), followHead: 1 },
    { id: 'side_r', name: '右侧发', role: 'side_hair_r', zIndex: 67, rgba: ellipse(130, 95, 8, 36, 245, 185, 214), followHead: 1 },
    { id: 'bang1', name: '刘海左束', role: 'front_hair', zIndex: 70, rgba: ellipse(90, 62, 12, 18, 248, 190, 218), followHead: 1 },
    { id: 'bang2', name: '刘海右束', role: 'front_hair', zIndex: 71, rgba: ellipse(110, 62, 12, 18, 248, 190, 218), followHead: 1 },
    { id: 'pins', name: '双侧发夹', role: 'hairpin', zIndex: 74, rgba: dualPin, followHead: 1 },
  ];

  // Dual-side hairpin on one layer must automatically split into 2 independent L/R layers
  const layers = visibleLayers({ name: 'Sop9Axis', width, height, landmarks: lm, parts }, lm);
  assert.equal(layers.filter((l) => l.part.role === 'hairpin').length, 2, 'Expected dual-side hairpin to split into L & R');

  const report = generateRigQaAudit({
    name: 'Sop9Axis',
    width,
    height,
    landmarks: lm,
    parts,
    headTuning: { faceTurnGain: 1.15, chinLiftGain: 1.1, chinDropGain: 1.05, sideHairFlipDeg: 3 },
  });
  assert.equal(report.stats.eyeSubWarpCount, 6, 'Expected 6 sibling 3-tier eyeball warps (WarpEyeL/R Inner/Mid/Outer)');
  assert.equal(report.stats.hasEyeSmileParams, true);
  assert.equal(report.stats.flippedTriangles, 0);
  assert.equal(report.eyesMouthZoom.rgba.length, report.eyesMouthZoom.width * report.eyesMouthZoom.height * 4);
  assert.equal(report.bald9Axis.rgba.length, report.bald9Axis.width * report.bald9Axis.height * 4);
  assert.equal(report.full9Axis.rgba.length, report.full9Axis.width * report.full9Axis.height * 4);
  assert.equal(report.diagExpr.rgba.length, report.diagExpr.width * report.diagExpr.height * 4);

  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { headTuning: { sideHairFlipDeg: 3 } });
  const warpIds = new Set(rig.warps.map((w) => w.id));
  for (const expected of [
    'WarpDepthHead',
    'WarpEyeL', 'WarpEyeLInner', 'WarpEyeLMid', 'WarpEyeLOuter',
    'WarpEyeR', 'WarpEyeRInner', 'WarpEyeRMid', 'WarpEyeROuter',
    'WarpBrowL', 'WarpBrowR',
    'WarpBangsStrand0', 'WarpBangsStrand1',
    'WarpBackHairLong0',
  ]) {
    assert.ok(warpIds.has(expected), `Missing SOP warp: ${expected}`);
  }

  // Verify FaceOutlineXY (`WarpDepthHead`) lifts chin UP on Look-Up (AngleY=+30) & drops chin DOWN on Look-Down (AngleY=-30)
  // while strictly preserving spherical skull vertical height (`|dH%| < 4.5%`) on BOTH Look-Up (zero compression!) and Look-Down (zero stretch!)
  const faceWarp = rig.warps.find((w) => w.id === 'WarpDepthHead')!;
  const nColsX = faceWarp.axes[0].keys.length;
  const midXIdx = faceWarp.axes[0].keys.indexOf(0);
  const frameRest = faceWarp.frames[1 * nColsX + midXIdx]; // AngleY = 0
  const frameDown = faceWarp.frames[0 * nColsX + midXIdx]; // AngleY = -30
  const frameUp = faceWarp.frames[2 * nColsX + midXIdx];   // AngleY = +30
  const sampleChinY = (g: Float32Array) => {
    const col = Math.round(0.5 * faceWarp.columns);
    const row = Math.round(0.41 * faceWarp.rows);
    return g[(row * (faceWarp.columns + 1) + col) * 2 + 1];
  };
  const sampleCrownY = (g: Float32Array) => {
    const col = Math.round(0.5 * faceWarp.columns);
    const row = Math.round(0.19 * faceWarp.rows);
    return g[(row * (faceWarp.columns + 1) + col) * 2 + 1];
  };
  assert.ok(sampleChinY(frameUp) < sampleChinY(frameRest) - 0.022, 'Look-Up (AngleY=+30) must strongly lift chin higher (smaller Y)');
  assert.ok(sampleChinY(frameDown) > sampleChinY(frameRest) + 0.030, 'Look-Down (AngleY=-30) must strongly drop chin lower over collar');
  const restHeadSpan = sampleChinY(frameRest) - sampleCrownY(frameRest);
  const upHeadSpan = sampleChinY(frameUp) - sampleCrownY(frameUp);
  const downHeadSpan = sampleChinY(frameDown) - sampleCrownY(frameDown);
  assert.ok(
    Math.abs(upHeadSpan - restHeadSpan) / restHeadSpan < 0.045,
    `Look-Up must preserve spherical skull height without vertical compression: rest=${restHeadSpan}, up=${upHeadSpan}`
  );
  assert.ok(
    Math.abs(downHeadSpan - restHeadSpan) / restHeadSpan < 0.045,
    `Look-Down must preserve spherical skull height without longitudinal stretching: rest=${restHeadSpan}, down=${downHeadSpan}`
  );

  // Verify WarpFrontHairMaster preserves bangs vertical span (`|dH%| < 4.5%`) on BOTH Look-Up and Look-Down (zero bangs squash or noodle stretch!)
  const frontMaster = rig.warps.find((w) => w.id === 'WarpFrontHairMaster')!;
  const fmColsX = frontMaster.axes[0].keys.length;
  const fmMidX = frontMaster.axes[0].keys.indexOf(0);
  const sampleFrontRowY = (g: Float32Array, yFrac: number) => {
    const col = Math.round(0.5 * frontMaster.columns);
    const row = Math.round(yFrac * frontMaster.rows);
    return g[(row * (frontMaster.columns + 1) + col) * 2 + 1];
  };
  const fmRest = frontMaster.frames[1 * fmColsX + fmMidX];
  const fmDown = frontMaster.frames[0 * fmColsX + fmMidX];
  const fmUp = frontMaster.frames[2 * fmColsX + fmMidX];
  const bangsRestSpan = sampleFrontRowY(fmRest, 0.30) - sampleFrontRowY(fmRest, 0.14);
  const bangsUpSpan = sampleFrontRowY(fmUp, 0.30) - sampleFrontRowY(fmUp, 0.14);
  const bangsDownSpan = sampleFrontRowY(fmDown, 0.30) - sampleFrontRowY(fmDown, 0.14);
  assert.ok(
    Math.abs(bangsUpSpan - bangsRestSpan) / bangsRestSpan < 0.045,
    `Look-Up must not compress bangs vertically: rest=${bangsRestSpan}, up=${bangsUpSpan}`
  );
  assert.ok(
    Math.abs(bangsDownSpan - bangsRestSpan) / bangsRestSpan < 0.045,
    `Look-Down must not stretch bangs vertically: rest=${bangsRestSpan}, down=${bangsDownSpan}`
  );

  // Verify Yanase Roto (@yanase_21) 3D Spherical Facial Latitude (`∨` on Look-Down, `∧` on Look-Up) & Signed Diagonal Orbital Tilt (`/` vs `\`):
  const eyeLWarp = rig.warps.find((w) => w.id === 'WarpEyeL')!;
  const eyeRWarp = rig.warps.find((w) => w.id === 'WarpEyeR')!;
  const sampleWarpPtY = (w: typeof eyeLWarp, axVal: number, ayVal: number, uFrac: number, vFrac = 0.30) => {
    const xi = w.axes[0].keys.indexOf(axVal);
    const yi = w.axes[1].keys.indexOf(ayVal);
    const fi = yi * w.axes[0].keys.length + xi;
    const c = Math.round(uFrac * w.columns);
    const r = Math.round(vFrac * w.rows);
    return w.frames[fi][(r * (w.columns + 1) + c) * 2 + 1];
  };
  // 1) Pure Look-Down (X=0, Y=-30) `∨` chevron: viewer-left eye's inner corner (larger X) dips lower (larger Y) than outer corner (smaller X)
  const ldOuterY = sampleWarpPtY(eyeLWarp, 0, -30, 0.25);
  const ldInnerY = sampleWarpPtY(eyeLWarp, 0, -30, 0.62);
  assert.ok(ldInnerY > ldOuterY + 0.002, `Pure Look-Down must form spherical ∨ chevron (inner=${ldInnerY} > outer=${ldOuterY})`);
  // 2) Pure Look-Up (X=0, Y=+30) `∧` arch: viewer-left eye's inner corner lifts higher (smaller Y) than outer corner
  const luOuterY = sampleWarpPtY(eyeLWarp, 0, 30, 0.25);
  const luInnerY = sampleWarpPtY(eyeLWarp, 0, 30, 0.62);
  assert.ok(luInnerY < luOuterY - 0.002, `Pure Look-Up must form spherical ∧ arch (inner=${luInnerY} < outer=${luOuterY})`);
  // 3) Signed 3D Diagonal Orbital Tilt:
  //    - LD (X=-30, Y=-30): receding viewer-left eye sits HIGHER (smaller Y) than forward viewer-right eye (`\` tilt)
  //    - LU (X=-30, Y=+30): receding viewer-left eye sits LOWER (larger Y) than forward viewer-right eye (`/` arch)
  const eyeLCenterLD = sampleWarpPtY(eyeLWarp, -30, -30, 0.38);
  const eyeRCenterLD = sampleWarpPtY(eyeRWarp, -30, -30, 0.62);
  assert.ok(eyeLCenterLD < eyeRCenterLD - 0.004, `Diagonal LD (-30,-30) must tilt \\ (leftEyeY=${eyeLCenterLD} < rightEyeY=${eyeRCenterLD})`);
  const eyeLCenterLU = sampleWarpPtY(eyeLWarp, -30, 30, 0.38);
  const eyeRCenterLU = sampleWarpPtY(eyeRWarp, -30, 30, 0.62);
  assert.ok(eyeLCenterLU > eyeRCenterLU + 0.004, `Diagonal LU (-30,+30) must arch / (leftEyeY=${eyeLCenterLU} > rightEyeY=${eyeRCenterLU})`);

  // Verify 3D occipital 后脑勺 (`WarpHairCrown`) is automatically synthesized when missing & counter-rotates opposite to face!
  assert.ok(
    report.stats.layerCount > layers.length,
    'Expected expandVolumetricSubparts to auto-synthesize 3D occipital 后脑勺 (part_occipital_crown) when hair_crown is absent'
  );
  const backWarp = rig.warps.find((w) => w.id === 'WarpDepthBack')!;
  const backMidX = backWarp.axes[0].keys.indexOf(0);
  const backCols = backWarp.axes[0].keys.length;
  const backRestY = backWarp.frames[1 * backCols + backMidX][(10 * (backWarp.columns + 1) + 11) * 2 + 1];
  const backDownY = backWarp.frames[0 * backCols + backMidX][(10 * (backWarp.columns + 1) + 11) * 2 + 1];
  const backUpY = backWarp.frames[2 * backCols + backMidX][(10 * (backWarp.columns + 1) + 11) * 2 + 1];
  assert.ok(backDownY < backRestY - 0.008, 'Look-Down (AngleY=-30) must counter-rotate rear hair UPWARD');
  assert.ok(backUpY > backRestY + 0.008, 'Look-Up (AngleY=+30) must counter-rotate rear hair DOWNWARD');

  // Verify far-side `side_hair_l` dynamically retreats behind `head_base` when turning viewer-left (`AngleX = -30`)
  const headBaseIdx = rig.meshes.findIndex((m) => m.id.includes('head_base'));
  const sideLMesh = rig.meshes.find((m) => m.id.includes('side_hair_l'))!;
  assert.ok(sideLMesh.drawOrder, 'Expected dynamic drawOrder on side_hair_l');
  assert.ok(
    sideLMesh.drawOrder[0] < 100 + headBaseIdx,
    `Expected side_hair_l at AngleX=-30 (${sideLMesh.drawOrder[0]}) to retreat behind head_base (${100 + headBaseIdx})`
  );
  const centerOrderIdx = sideLMesh.axes[0].keys.indexOf(0);
  assert.ok(
    sideLMesh.drawOrder[centerOrderIdx] > 100 + headBaseIdx,
    'Expected side_hair_l at AngleX=0 to stay in front of head_base'
  );
});

test('buildCubismCmo3Project generates a valid CAFF .cmo3 archive with resolved XML references, clipping, multiply blend, and Chinese labels', async (t) => {
  const width = 160;
  const height = 200;
  const lm = normalizeLandmarks({
    headCenter: { x: 0.5, y: 0.32 },
    headPivot: { x: 0.5, y: 0.45 },
    faceRadius: { rx: 0.14, ry: 0.13 },
    leftEye: { x: 0.43, y: 0.32, w: 0.07, h: 0.05 },
    rightEye: { x: 0.57, y: 0.32, w: 0.07, h: 0.05 },
    mouth: { x: 0.5, y: 0.39, w: 0.05, h: 0.025 },
  });
  const fillBox = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  };

  const parts: CubismPartSource[] = [
    { id: 'body', name: '躯干', role: 'body_base', zIndex: 10, rgba: fillBox(56, 92, 104, 180, 240, 224, 218), followHead: 0 },
    { id: 'face', name: '脸底', role: 'head_base', zIndex: 30, rgba: fillBox(58, 42, 102, 94, 253, 235, 226), followHead: 1 },
    { id: 'face_shadow', name: '刘海投影', role: 'front_hair_shadow', zIndex: 35, rgba: fillBox(62, 46, 98, 56, 180, 150, 165), blendMode: 'multiply', followHead: 1 },
    { id: 'sclera_l', name: '左眼白', role: 'eye_sclera_l', zIndex: 42, rgba: fillBox(64, 60, 74, 68, 255, 255, 255), followHead: 1 },
    { id: 'iris_l', name: '左虹膜', role: 'eye_iris_l', zIndex: 44, rgba: fillBox(66, 61, 72, 67, 195, 55, 85), followHead: 1 },
    { id: 'bangs', name: '前发刘海', role: 'front_hair', zIndex: 60, rgba: fillBox(54, 34, 106, 64, 90, 70, 120), followHead: 1 },
    {
      id: 'ear_l',
      name: '左兔耳(按键开关)',
      role: 'bunny_ear',
      zIndex: 62,
      rgba: fillBox(58, 12, 72, 38, 248, 200, 224),
      followHead: 1,
      toggleParam: 'ParamToggleEar',
      toggleLabel: '兔耳开关',
      toggleDefault: 0,
    },
    {
      id: 'cloak',
      name: '斗篷(按键开关)',
      role: 'accessory',
      zIndex: 80,
      rgba: fillBox(44, 94, 116, 186, 60, 52, 92),
      followHead: 0,
      toggleParam: 'ParamToggleCloak',
      toggleLabel: '斗篷开关',
      toggleDefault: 1,
    },
  ];

  const encodePngNode = async (pixels: Uint8ClampedArray<ArrayBuffer>, size: number) => {
    const page = new PNG({ width: size, height: size });
    page.data = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return new Uint8Array(PNG.sync.write(page));
  };

  const { cmo3Bytes, pageCount } = await buildCubismCmo3Project(
    { name: '魔女_联觉', width, height, landmarks: lm, parts },
    encodePngNode
  );
  assert.ok(pageCount >= 1);
  assert.ok(cmo3Bytes.byteLength > 4096);

  // 1. Parse & verify binary CAFF header, XOR obfuscation, BEB128 strings, and guard bytes
  assert.equal(Buffer.from(cmo3Bytes.subarray(0, 4)).toString('ascii'), 'CAFF');
  assert.deepEqual([...cmo3Bytes.subarray(4, 7)], [0, 0, 0]);
  assert.equal(Buffer.from(cmo3Bytes.subarray(7, 11)).toString('ascii'), '----');
  assert.equal(cmo3Bytes[cmo3Bytes.length - 2], 98); // 'b'
  assert.equal(cmo3Bytes[cmo3Bytes.length - 1], 99); // 'c'

  const dv = new DataView(cmo3Bytes.buffer, cmo3Bytes.byteOffset, cmo3Bytes.byteLength);
  const keyI32 = dv.getInt32(14, false);
  const keyU32 = keyI32 >>> 0;
  // Cubism's Java CAFF reader computes the 64-bit XOR mask as `((long) key << 32) | key`
  const keyHi32 = keyI32 < 0 ? 0xffffffff : keyU32;
  const keyU8 = keyU32 & 0xff;
  assert.equal(cmo3Bytes[26], 127); // NO_PREVIEW
  assert.equal(cmo3Bytes[27], 127); // NO_PREVIEW

  let pos = 54;
  const entryCount = (dv.getUint32(pos, false) ^ keyU32) >>> 0;
  pos += 4;
  assert.equal(entryCount, pageCount + 1);

  const readBeb128Str = (): string => {
    let len = 0;
    while (true) {
      const b = cmo3Bytes[pos++] ^ keyU8;
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    const raw = new Uint8Array(len);
    for (let i = 0; i < len; i++) raw[i] = cmo3Bytes[pos++] ^ keyU8;
    return Buffer.from(raw).toString('utf8');
  };

  const entries: Array<{ path: string; tag: string; startPos: number; byteSize: number; comp: number }> = [];
  for (let i = 0; i < entryCount; i++) {
    const entryPath = readBeb128Str();
    const tag = readBeb128Str();
    const startHi = (dv.getUint32(pos, false) ^ keyHi32) >>> 0;
    const startLo = (dv.getUint32(pos + 4, false) ^ keyU32) >>> 0;
    assert.equal(startHi, 0);
    pos += 8;
    const byteSize = (dv.getUint32(pos, false) ^ keyU32) >>> 0;
    pos += 4;
    const isObf = cmo3Bytes[pos++] ^ keyU8;
    assert.equal(isObf, 1);
    const comp = cmo3Bytes[pos++] ^ keyU8;
    pos += 8;
    entries.push({ path: entryPath, tag, startPos: startLo, byteSize, comp });
  }

  // 2. Verify embedded PNG atlas entry decodes cleanly
  const pngEntry = entries.find((e) => e.path === 'imageFileBuf_0.png')!;
  assert.ok(pngEntry);
  assert.equal(pngEntry.comp, 16); // Raw
  const pngRaw = new Uint8Array(pngEntry.byteSize);
  for (let i = 0; i < pngEntry.byteSize; i++) pngRaw[i] = cmo3Bytes[pngEntry.startPos + i] ^ keyU8;
  const decodedAtlas = PNG.sync.read(Buffer.from(pngRaw));
  assert.ok(decodedAtlas.width >= 256 && decodedAtlas.width === decodedAtlas.height);

  // 3. Verify main.xml ZIP ("contents") unpacks & passes strict xs.id / xs.ref / idstr checks
  const xmlEntry = entries.find((e) => e.path === 'main.xml')!;
  assert.ok(xmlEntry);
  assert.equal(xmlEntry.tag, 'main_xml');
  assert.equal(xmlEntry.comp, 33); // Fast (ZIP)
  const xmlZipBytes = new Uint8Array(xmlEntry.byteSize);
  for (let i = 0; i < xmlEntry.byteSize; i++) xmlZipBytes[i] = cmo3Bytes[xmlEntry.startPos + i] ^ keyU8;
  const xmlZip = await JSZip.loadAsync(xmlZipBytes);
  const contentsFile = xmlZip.file('contents');
  assert.ok(contentsFile, 'Expected main.xml ZIP stream to contain entry "contents"');
  const xmlText = await contentsFile.async('text');

  assert.ok(xmlText.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xmlText.includes('<CWarpDeformerSource '));
  assert.ok(xmlText.includes('<CRotationDeformerSource '), 'Expected 头-Z轴 CRotationDeformerSource neck rotation deformer');
  assert.ok(xmlText.includes('<CWarpDeformerBezierExtension>'), 'Expected Cubism Bezier edit levels 2 & 3 on Warp deformers');
  assert.ok(xmlText.includes('<CArtMeshSource '));
  assert.ok(xmlText.includes('v="MULTIPLY"'), 'Expected multiply blend mode to map to ColorComposition MULTIPLY');
  assert.ok(xmlText.includes('斗篷(按键开关)'), 'Expected Chinese layer localName to be preserved');
  assert.ok(xmlText.includes('<s xs.n="localName">头-Z轴</s>'), 'Expected commercial Chinese deformer localName');
  assert.ok(xmlText.includes('<s xs.n="localName">脸-九轴</s>'), 'Expected commercial Chinese face 9-axis deformer');
  assert.ok(xmlText.includes('<s xs.n="localName">前发</s>'), 'Expected semantic nested Part folder hierarchy');
  assert.ok(xmlText.includes('<s xs.n="name">头部九轴</s>'), 'Expected organized CParameterGroup folder');
  assert.ok(xmlText.includes('idstr="ParamGroupRoot"'), 'Expected Cubism canonical ParamGroupRoot identifier');
  assert.ok(xmlText.includes('<s xs.n="localName">兔耳开关-开关</s>'), 'Expected Switch Warp for default-off bunny ear toggle');
  const earMeshBlock = xmlText.split('<CArtMeshSource ').find((blk) => blk.includes('<s xs.n="localName">左兔耳(按键开关)</s>'));
  assert.ok(earMeshBlock, 'Expected bunny ear CArtMeshSource');
  assert.ok(
    !earMeshBlock.includes('<f xs.n="opacity">0.0</f>'),
    'Default-off toggle mesh with dynamic drawOrder must keep intrinsic 1.0 ArtMesh opacity under its Switch Warp'
  );
  assert.ok(xmlText.includes('角度 X'), 'Expected localized Cubism parameter label to be preserved');
  assert.match(xmlText, /<carray_list xs\.n="clipGuidList" count="1">\s*<CDrawableGuid xs\.ref="#\d+" \/>/);

  // Every KeyformGridSource must bind at most 2 parameters (commercial Cubism orthogonal 1D/2D rule)
  for (const m of xmlText.matchAll(/<array_list xs\.n="keyformBindings" count="(\d+)"/g)) {
    const bindCount = Number(m[1]);
    assert.ok(bindCount <= 2, `Expected orthogonal <=2 parameter bindings per deformer/mesh, got ${bindCount}`);
  }

  const ids = new Set<string>();
  for (const m of xmlText.matchAll(/\bxs\.id="(#\d+)"/g)) {
    assert.ok(!ids.has(m[1]), `Duplicate xs.id=${m[1]} in main.xml`);
    ids.add(m[1]);
  }
  assert.ok(ids.size > 100);
  for (const m of xmlText.matchAll(/\bxs\.ref="(#\d+)"/g)) {
    assert.ok(ids.has(m[1]), `Unresolved xs.ref=${m[1]} in main.xml`);
  }
  for (const m of xmlText.matchAll(/\bidstr="([^"]*)"/g)) {
    assert.match(m[1], /^[A-Za-z_][A-Za-z0-9_]{0,62}$/, `Invalid Cubism idstr: ${m[1]}`);
  }

  // 4. Verify CLI `convertRigToCubismPackage(..., 'cmo3')` writes a .cmo3 file on disk
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prism-cmo3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = new JSZip();
  const layer = new PNG({ width: 24, height: 24 });
  layer.data.fill(255);
  archive.file('head_base.png', PNG.sync.write(layer));
  archive.file('rig.model.json', JSON.stringify({ name: 'CliCmo3', parts: [{ role: 'head_base', file: 'head_base.png' }] }));
  const inZip = path.join(dir, 'in.zip');
  const outCmo3 = path.join(dir, 'out.cmo3');
  await writeFile(inZip, await archive.generateAsync({ type: 'nodebuffer' }));
  const cliRes = await convertRigToCubismPackage(inZip, outCmo3, 'CliCmo3', 'cmo3');
  assert.ok(cliRes.bytes > 2048);
  const diskBytes = await readFile(outCmo3);
  assert.equal(diskBytes.subarray(0, 4).toString('ascii'), 'CAFF');
});
