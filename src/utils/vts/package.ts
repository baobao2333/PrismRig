import JSZip from 'jszip';
import { buildCubismPhysics3Json, sanitizeCubismModelId, type CubismPackageInput } from '../cubismBuilder';
import { normalizeLandmarks } from '../rigArchive';
import { drawAtlasPage, packAtlas, visibleLayers } from './atlas';
import { buildRuntimeRig } from './rig';
import { writeMoc3 } from './moc3';
import { repairDecomposedParts } from './repair';
import { expandVolumetricSubparts } from './subparts';

type EncodePng = (pixels: Uint8ClampedArray<ArrayBuffer>, size: number) => Promise<Uint8Array>;

function runtimeId(name: string) {
  let stem = sanitizeCubismModelId(name).slice(0, 48);
  if (/^(con|nul|aux|prn|com\d|lpt\d)$/i.test(stem)) stem = `KomaRig_${stem}`;
  if (/^[\w -]+$/.test(name) && name.length <= 48) return stem;
  // Non-Latin display names can otherwise all resolve to the same installation folder.
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return `${stem}_${(hash >>> 0).toString(16)}`;
}

function makeCommercialPendulum(
  id: string,
  name: string,
  inputs: Array<{ id: string; weight: number; type: 'X' | 'Y' | 'Angle'; reflect?: boolean }>,
  outputId: string,
  scale: number,
  vertexCount = 6,
  mobility = 0.75,
  delay = 0.39
) {
  const vertices = Array.from({ length: vertexCount }, (_, idx) => ({
    Position: { X: 0, Y: idx * 8 },
    Mobility: idx === 0 ? 0 : mobility,
    Delay: idx === 0 ? 0 : delay,
    Acceleration: idx === 0 ? 0 : 1.0,
    Radius: idx === 0 ? 0 : 8,
  }));
  return {
    dict: { Id: id, Name: name },
    setting: {
      Id: id,
      Input: inputs.map((i) => ({
        Source: { Target: 'Parameter', Id: i.id },
        Weight: i.weight,
        Type: i.type,
        Reflect: Boolean(i.reflect),
      })),
      Output: [
        {
          Destination: { Target: 'Parameter', Id: outputId },
          VertexIndex: Math.min(vertexCount - 1, 2),
          Scale: scale,
          Weight: 100,
          Type: 'Angle' as const,
          Reflect: false,
        },
      ],
      Vertices: vertices,
      Normalization: {
        Position: { Minimum: -10, Default: 0, Maximum: 10 },
        Angle: { Minimum: -10, Default: 0, Maximum: 10 },
      },
    },
  };
}

function runtimePhysics(parts: CubismPackageInput['parts'], ids: Set<string>) {
  const physics = buildCubismPhysics3Json(parts);
  const settings = physics.PhysicsSettings.filter((s) => ids.has(s.Output[0].Destination.Id));
  for (const setting of settings) {
    // The runtime hair axes use [-1, 1]. The editor presets target wider user-defined ranges.
    setting.Output[0].Scale *= 0.08;
    setting.Input.push({ Source: { Target: 'Parameter', Id: 'ParamBodyAngleZ' }, Weight: 40, Type: 'Angle', Reflect: false });
    setting.Input = setting.Input.filter((input) => ids.has(input.Source.Id));
  }

  const dict = physics.Meta.PhysicsDictionary.filter((entry) => settings.some((s) => s.Id === entry.Id));

  // Commercial multi-pendulum physics calibrated to Aiduo 3.0 (mob=0.75, delay=0.39):
  // Y-axis hair bounce, blink-reactive bunny ears, and glossy eye spring jiggle!
  const extras: Array<ReturnType<typeof makeCommercialPendulum>> = [];
  if (ids.has('ParamHairFrontY')) {
    extras.push(
      makeCommercialPendulum(
        'PhysicsSetting_HairFrontY',
        '前发 Y 摆动',
        [
          { id: 'ParamAngleY', weight: 35, type: 'X' },
          { id: 'ParamBreath', weight: 20, type: 'X' },
        ],
        'ParamHairFrontY',
        2.2,
        6
      )
    );
  }
  if (ids.has('ParamHairBackY')) {
    extras.push(
      makeCommercialPendulum(
        'PhysicsSetting_HairBackY',
        '后发 Y 摆动',
        [
          { id: 'ParamAngleY', weight: 35, type: 'X' },
          { id: 'ParamBreath', weight: 20, type: 'X' },
        ],
        'ParamHairBackY',
        2.4,
        6
      )
    );
  }
  if (ids.has('ParamEarL')) {
    extras.push(
      makeCommercialPendulum(
        'PhysicsSetting_EarL',
        '左耳物理(含眨眼联动)',
        [
          { id: 'ParamAngleX', weight: 15, type: 'X' },
          { id: 'ParamAngleY', weight: 15, type: 'X' },
          { id: 'ParamAngleZ', weight: 100, type: 'Angle' },
          { id: 'ParamEyeLOpen', weight: 18, type: 'X' },
        ],
        'ParamEarL',
        2.6,
        8
      )
    );
  }
  if (ids.has('ParamEarR')) {
    extras.push(
      makeCommercialPendulum(
        'PhysicsSetting_EarR',
        '右耳物理(含眨眼联动)',
        [
          { id: 'ParamAngleX', weight: 15, type: 'X' },
          { id: 'ParamAngleY', weight: 15, type: 'X' },
          { id: 'ParamAngleZ', weight: 100, type: 'Angle' },
          { id: 'ParamEyeROpen', weight: 18, type: 'X' },
        ],
        'ParamEarR',
        2.6,
        8
      )
    );
  }
  if (ids.has('ParamEyePhysics')) {
    extras.push(
      makeCommercialPendulum(
        'PhysicsSetting_EyeJiggle',
        '眼部果冻物理',
        [
          { id: 'ParamAngleX', weight: 12, type: 'X' },
          { id: 'ParamAngleY', weight: 12, type: 'X' },
          { id: 'ParamAngleZ', weight: 70, type: 'Angle' },
          { id: 'ParamEyeLOpen', weight: 22, type: 'X' },
          { id: 'ParamEyeROpen', weight: 22, type: 'X' },
        ],
        'ParamEyePhysics',
        1.8,
        6
      )
    );
  }

  for (const ex of extras) {
    ex.setting.Input = ex.setting.Input.filter((input) => ids.has(input.Source.Id));
    if (ex.setting.Input.length > 0) {
      settings.push(ex.setting);
      dict.push(ex.dict);
    }
  }

  physics.PhysicsSettings = settings;
  Object.assign(physics.Meta, {
    PhysicsSettingCount: settings.length,
    TotalInputCount: settings.reduce((sum, s) => sum + s.Input.length, 0),
    TotalOutputCount: settings.reduce((sum, s) => sum + s.Output.length, 0),
    VertexCount: settings.reduce((sum, s) => sum + s.Vertices.length, 0),
    PhysicsDictionary: dict,
  });
  return physics;
}

export async function buildVtsPackage(input: CubismPackageInput, encodePng: EncodePng, name = input.name) {
  const { width, height } = input;
  const lm = normalizeLandmarks(input.landmarks);
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('模型画布尺寸无效。');
  const { headCenter, headPivot, bustCenter, faceRadius } = lm;
  const coords = [headCenter.x, headCenter.y, headPivot.x, headPivot.y, bustCenter.y];
  if (coords.some((v) => v < 0 || v > 1) || faceRadius.rx <= 0 || faceRadius.ry <= 0) {
    throw new Error('请检查头部和身体锚点后重新导出。');
  }
  const repairedParts = repairDecomposedParts(input.parts, width, height);
  const expandedParts = expandVolumetricSubparts(repairedParts, width, height, lm);
  const layers = visibleLayers({ ...input, parts: expandedParts }, lm);
  const { tiles, size, pages } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, {
    maxYawDeg: input.maxYawDeg,
    headTuning: input.headTuning,
  });
  const ids = new Set(rig.parameters.map((axis) => axis.id));
  const physics = runtimePhysics(layers.map((layer) => layer.part), ids);
  const id = runtimeId(name);
  const zip = new JSZip();
  const folder = zip.folder(id)!;
  const json = (suffix: string, data: unknown) => folder.file(`${id}.${suffix}.json`, JSON.stringify(data, null, 2));
  folder.file(`${id}.moc3`, writeMoc3(rig), { compression: 'DEFLATE' });
  const textures: string[] = [];
  for (let page = 0; page < pages; page++) {
    const path = `${id}.${size}/texture_${String(page).padStart(2, '0')}.png`;
    const pixels = drawAtlasPage(tiles, page, size, width);
    folder.file(path, await encodePng(pixels, size));
    textures.push(path);
  }
  // Collect distinct toggle/expression parameters declared on parts to emit native Cubism .exp3.json expressions!
  const toggleSpecs = new Map<string, { id: string; name: string }>();
  for (const layer of layers) {
    if (!layer.part.toggleParam) continue;
    const paramId = layer.part.toggleParam.startsWith('Param')
      ? layer.part.toggleParam
      : `Param${layer.part.toggleParam}`;
    if (!ids.has(paramId) || toggleSpecs.has(paramId)) continue;
    toggleSpecs.set(paramId, {
      id: paramId,
      name: layer.part.toggleLabel?.trim() || paramId.slice(5),
    });
  }
  const expressions: Array<{ Name: string; File: string }> = [];
  for (const spec of toggleSpecs.values()) {
    const relFile = `expressions/${spec.id}.exp3.json`;
    folder.file(
      relFile,
      JSON.stringify(
        {
          Type: 'Live2D Expression',
          FadeInTime: 0.25,
          FadeOutTime: 0.25,
          Parameters: [{ Id: spec.id, Value: 1, Blend: 'Overwrite' }],
        },
        null,
        2
      )
    );
    expressions.push({ Name: spec.name, File: relFile });
  }

  if (physics.PhysicsSettings.length) json('physics3', physics);
  json('cdi3', {
    Version: 3,
    Parameters: rig.parameters.map(({ id: pId }) => ({
      Id: pId,
      GroupId: toggleSpecs.has(pId) ? 'ParamGroupToggles' : '',
      Name: toggleSpecs.get(pId)?.name || pId.slice(5),
    })),
    ParameterGroups: toggleSpecs.size
      ? [{ Id: 'ParamGroupToggles', GroupId: '', Name: '表情与配件开关' }]
      : [],
    Parts: rig.meshes.map((mesh, i) => ({ Id: `Part${mesh.id}`, Name: layers[i].part.name })),
  });
  const groups = [
    { Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamEyeROpen'].filter((key) => ids.has(key)) },
    { Target: 'Parameter', Name: 'LipSync', Ids: ['ParamMouthOpenY'].filter((key) => ids.has(key)) },
  ];
  // Let VTS create its own per-installation .vtube.json and device-specific tracking setup,
  // while exposing all toggle expressions natively via FileReferences.Expressions for 1-click VTS hotkeys!
  json('model3', {
    Version: 3,
    FileReferences: {
      Moc: `${id}.moc3`,
      Textures: textures,
      Physics: physics.PhysicsSettings.length ? `${id}.physics3.json` : undefined,
      DisplayInfo: `${id}.cdi3.json`,
      Expressions: expressions.length ? expressions : undefined,
    },
    Groups: groups.filter((group) => group.Ids.length),
    HitAreas: [],
  });
  return { zip, modelId: id, layerCount: layers.length };
}
