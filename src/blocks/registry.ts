/**
 * Block registry and block-state table.
 *
 * A block *definition* is immutable data loaded from `data/blocks.json`. A block *state* is a
 * definition plus a value for each of its properties (axis, half, level, ...). Every state gets a
 * compact runtime number so chunk storage, lighting and meshing can work on typed arrays.
 *
 * Runtime state numbers are NOT stable across builds. Persistent data must use `stateToString`
 * / `parseState`, which round-trip through the stable identifier and property names.
 */
import { GameError, ValidationReport } from '../core/errors.ts';
import { Registry, isValidId } from '../core/registry.ts';
import { boxQuads, crossQuads, type Box, type ModelQuad } from './faces.ts';
import { FACING6, SHAPE_PROPERTIES, SHAPE_TEXTURES, WIRE_BRIGHTNESS, frontFaces, pistonBaseGeometry, shapeGeometry } from './shapes.ts';

export const RenderLayer = { None: 0, Opaque: 1, Cutout: 2, Translucent: 3 } as const;
export const TintType = { None: 0, Grass: 1, Foliage: 2, Water: 3, GrassMasked: 4 } as const;
export const ModelKind = { None: 0, Cube: 1, Quads: 2, Fluid: 3 } as const;

const TINT_NAMES: Record<string, number> = {
  none: TintType.None,
  grass: TintType.Grass,
  foliage: TintType.Foliage,
  water: TintType.Water,
  grass_masked: TintType.GrassMasked,
};
const LAYER_NAMES: Record<string, number> = {
  opaque: RenderLayer.Opaque,
  cutout: RenderLayer.Cutout,
  translucent: RenderLayer.Translucent,
};
const FACE_KEYS = ['bottom', 'top', 'north', 'south', 'west', 'east'] as const;

/** Property schemas implied by each model type. Order and value order are part of the state encoding. */
const MODEL_PROPERTIES: Record<string, readonly BlockProperty[]> = {
  ...SHAPE_PROPERTIES,
  /** A cube that lights up while powered: `off` and `on` textures, glowing at litLuminance. */
  lamp: [{ name: 'lit', values: ['false', 'true'] }],
  /** Pushes blocks in front of it when powered; the head is a separate block while extended. */
  piston: [FACING6, { name: 'extended', values: ['false', 'true'] }],
  /** Watches the block in front of it and gives a short pulse out of its back when that changes. */
  observer: [FACING6, { name: 'powered', values: ['false', 'true'] }],
  /** A six-way facing cube that acts once per signal it receives (dispensers, droppers). */
  facing6: [FACING6, { name: 'triggered', values: ['false', 'true'] }],
  none: [],
  cube: [],
  cross: [],
  torch: [],
  pillar: [{ name: 'axis', values: ['y', 'x', 'z'] }],
  slab: [{ name: 'half', values: ['bottom', 'top', 'double'] }],
  /** A cube with a distinct front face that turns toward the player when placed. */
  facing: [{ name: 'facing', values: ['north', 'south', 'west', 'east'] }],
  fluid: [{ name: 'level', values: ['0', '1', '2', '3', '4', '5', '6', '7'] }],
  /**
   * A chest: drawn by the client as an animated model (body and hinged lid) rather than in the
   * chunk mesh, slightly smaller than a full block, and turned toward the placer.
   */
  chest: [{ name: 'facing', values: ['north', 'south', 'west', 'east'] }],
  /** Tilled soil: dry or moist (darker), slightly lower than a full block. */
  farmland: [{ name: 'moist', values: ['false', 'true'] }],
  /** A crop: a cross of leaves that changes texture as it grows (age 0..7 over its stage textures). */
  crop: [{ name: 'age', values: ['0', '1', '2', '3', '4', '5', '6', '7'] }],
  /** A two-cell bed: a foot and a head, the head lying in the facing direction from the foot. */
  bed: [
    { name: 'facing', values: ['north', 'south', 'west', 'east'] },
    { name: 'part', values: ['foot', 'head'] },
  ],
  /** A facing cube that can also be lit (furnaces): the front swaps texture and the block glows. */
  machine: [
    { name: 'facing', values: ['north', 'south', 'west', 'east'] },
    { name: 'lit', values: ['false', 'true'] },
  ],
};

export interface BlockProperty {
  readonly name: string;
  readonly values: readonly string[];
}

/** Shape of an entry in data/blocks.json. See docs/DATA_FORMATS.md. */
export interface RawBlockDef {
  id: string;
  model: { type: string; textures?: Record<string, string>; texture?: string; tint?: Record<string, string> | string; stages?: string[] };
  hardness?: number;
  resistance?: number;
  tool?: string;
  tier?: number;
  sound?: string;
  tags?: string[];
  luminance?: number;
  /** Light emitted while a machine block is lit (model "machine"). */
  litLuminance?: number;
  opacity?: number;
  friction?: number;
  render?: string;
  collision?: boolean;
  replaceable?: boolean;
  cullSame?: boolean;
  /** Tags; the block below must have at least one or this block cannot be placed / pops off. */
  supportBelow?: string[];
  loot?: string;
  fluid?: { tickRate: number; flowDistance: number; dragScale: number };
  /** When true the block drops nothing unless mined with its tool at its tier. Defaults to true for pickaxe blocks. */
  requiresTool?: boolean;
  /** Persistent per-block data (containers, machines). Names a block-entity type. */
  blockEntity?: string;
  /** What using (right-clicking) the block does, e.g. "crafting" opens a 3x3 grid. */
  interaction?: string;
}

export interface BlockDef {
  readonly id: string;
  readonly index: number;
  readonly modelType: string;
  /** Seconds-scale mining resistance; negative means unbreakable. */
  readonly hardness: number;
  /** Explosion resistance. */
  readonly resistance: number;
  readonly tool: string;
  /** Minimum tool tier needed to harvest (0 wood, 1 stone, 2 iron, 3 azurite, 4 glimmer). */
  readonly tier: number;
  readonly requiresTool: boolean;
  readonly blockEntity: string;
  readonly interaction: string;
  readonly sound: string;
  readonly tags: ReadonlySet<string>;
  readonly friction: number;
  readonly renderLayer: number;
  readonly collision: boolean;
  readonly replaceable: boolean;
  readonly cullSame: boolean;
  readonly supportBelow: readonly string[];
  readonly loot: string;
  readonly properties: readonly BlockProperty[];
  readonly baseState: number;
  readonly stateCount: number;
  readonly defaultState: number;
  readonly fluid: RawBlockDef['fluid'] | undefined;
  readonly raw: RawBlockDef;
}

export interface CubeModel {
  /** Texture layer per face direction. */
  readonly layers: readonly number[];
  readonly tints: readonly number[];
  /** 1 = rotate the texture a quarter turn on that face (used by sideways pillars). */
  readonly rot: readonly number[];
}

/** Minimal read access to block states; implemented by worlds, chunks and test fixtures. */
export interface BlockReader {
  getState(x: number, y: number, z: number): number;
}

const FULL_BOX: readonly number[] = [0, 0, 0, 1, 1, 1];
/** Height of a bed (mattress top). */
export const BED_HEIGHT = 9 / 16;
/** Chest body plus closed lid: 1/16 in from every side, 14/16 tall. */
export const CHEST_BOX: readonly number[] = [1 / 16, 0, 1 / 16, 15 / 16, 14 / 16, 15 / 16];
const NO_BOXES: readonly number[] = [];

export class BlockRegistry {
  readonly defs = new Registry<BlockDef>('block');
  /** Chest states: texture layer of the inside of the box, seen when the lid is open. */
  readonly chestInsideLayer: number[] = [];
  /** Texture layer drawn as the item icon, when the block names one (doors, rails, ladders). */
  readonly iconLayers: number[] = [];
  /** Sorted list of every texture name referenced by a block model. Index = texture layer. */
  textureNames: string[] = [];

  stateCount = 0;
  /* Per-state lookup tables (index = runtime state id). */
  blockIndex!: Uint16Array;
  /** 1 if the state is a full opaque cube: hides neighbouring faces and blocks all light. */
  opaque!: Uint8Array;
  /** Light lost when passing through this state (0..15). */
  lightOpacity!: Uint8Array;
  emission!: Uint8Array;
  /** 1 if entities collide with the state. */
  solid!: Uint8Array;
  /** 1 if the collision shape is exactly the unit cube (fast path). */
  fullCube!: Uint8Array;
  renderLayer!: Uint8Array;
  modelKind!: Uint8Array;
  replaceable!: Uint8Array;
  fluid!: Uint8Array;
  cullSame!: Uint8Array;

  private cubeModels: (CubeModel | undefined)[] = [];
  private quadModels: (readonly ModelQuad[] | undefined)[] = [];
  private collision: (readonly number[])[] = [];
  private selection: (readonly number[])[] = [];
  private stateStrings: string[] = [];
  private readonly parseCache = new Map<string, number>();
  private readonly tagIndex = new Map<string, Uint8Array>();

  airState = 0;

  /** Builds the registry from raw definitions. Collects every problem before failing. */
  static fromData(raw: readonly RawBlockDef[]): BlockRegistry {
    const reg = new BlockRegistry();
    reg.load(raw);
    return reg;
  }

  private load(raw: readonly RawBlockDef[]): void {
    const report = new ValidationReport();
    const textures = new Set<string>();
    const seen = new Set<string>();

    for (const r of raw) {
      const where = `block "${r?.id}"`;
      if (!r || !isValidId(r.id)) {
        report.error(`${where}: invalid identifier`);
        continue;
      }
      if (seen.has(r.id)) {
        report.error(`${where}: duplicate identifier`);
        continue;
      }
      seen.add(r.id);
      if (!r.model || !(r.model.type in MODEL_PROPERTIES)) {
        report.error(`${where}: unknown model type "${r.model?.type}"`);
        continue;
      }
      if (r.render !== undefined && !(r.render in LAYER_NAMES)) report.error(`${where}: unknown render layer "${r.render}"`);
      if (r.luminance !== undefined && (r.luminance < 0 || r.luminance > 15)) report.error(`${where}: luminance must be 0..15`);
      if (r.litLuminance !== undefined && ((r.model.type !== 'machine' && r.model.type !== 'lamp' && r.model.type !== 'signal_torch') || r.litLuminance < 0 || r.litLuminance > 15)) report.error(`${where}: litLuminance must be 0..15 and needs model "machine"`);
      if (r.opacity !== undefined && (r.opacity < 0 || r.opacity > 15)) report.error(`${where}: opacity must be 0..15`);
      for (const t of this.modelTextures(r, report, where)) textures.add(t);
    }
    if (raw.length === 0 || raw[0]!.id !== 'lw:air') report.error('The first block definition must be "lw:air" (state 0 is air).');
    report.throwIfFailed('Block definitions', 'registry');

    this.textureNames = [...textures].sort();
    const layerOf = new Map(this.textureNames.map((n, i) => [n, i]));

    let nextState = 0;
    for (const r of raw) {
      const properties = MODEL_PROPERTIES[r.model.type]!;
      const stateCount = properties.reduce((n, p) => n * p.values.length, 1);
      const type = r.model.type;
      const isNone = type === 'none';
      const def: BlockDef = {
        id: r.id,
        index: this.defs.size,
        modelType: type,
        hardness: r.hardness ?? 1,
        resistance: r.resistance ?? r.hardness ?? 1,
        tool: r.tool ?? 'none',
        tier: r.tier ?? 0,
        requiresTool: r.requiresTool ?? r.tool === 'pickaxe',
        blockEntity: r.blockEntity ?? '',
        interaction: r.interaction ?? (r.blockEntity ?? ''),
        sound: r.sound ?? 'stone',
        tags: new Set(r.tags ?? []),
        friction: r.friction ?? 0.6,
        renderLayer: isNone ? RenderLayer.None : LAYER_NAMES[r.render ?? 'opaque']!,
        collision: r.collision ?? (type === 'lamp' || type === 'piston' || type === 'observer' || type === 'facing6' || type in SHAPE_PROPERTIES || type === 'cube' || type === 'pillar' || type === 'slab' || type === 'facing' || type === 'machine' || type === 'chest' || type === 'bed' || type === 'farmland'),
        replaceable: r.replaceable ?? (isNone || type === 'fluid'),
        cullSame: r.cullSame ?? type === 'fluid',
        supportBelow: r.supportBelow ?? [],
        loot: r.loot ?? `blocks/${r.id.split(':')[1]}`,
        properties,
        baseState: nextState,
        stateCount,
        defaultState: nextState,
        fluid: r.fluid,
        raw: r,
      };
      this.defs.register(def);
      nextState += stateCount;
    }
    this.defs.freeze();
    if (nextState > 0xffff) {
      throw new GameError(`Too many block states (${nextState}); the limit is 65535`, {
        subsystem: 'registry',
        code: 'blocks.too_many_states',
        severity: 'fatal',
      });
    }

    this.stateCount = nextState;
    const n = nextState;
    this.blockIndex = new Uint16Array(n);
    this.opaque = new Uint8Array(n);
    this.lightOpacity = new Uint8Array(n);
    this.emission = new Uint8Array(n);
    this.solid = new Uint8Array(n);
    this.fullCube = new Uint8Array(n);
    this.renderLayer = new Uint8Array(n);
    this.modelKind = new Uint8Array(n);
    this.replaceable = new Uint8Array(n);
    this.fluid = new Uint8Array(n);
    this.cullSame = new Uint8Array(n);

    for (const def of this.defs.values()) {
      for (let i = 0; i < def.stateCount; i++) this.buildState(def, def.baseState + i, layerOf);
      for (const tag of def.tags) {
        let bits = this.tagIndex.get(tag);
        if (!bits) {
          bits = new Uint8Array(this.defs.size);
          this.tagIndex.set(tag, bits);
        }
        bits[def.index] = 1;
      }
    }
    this.airState = this.defs.require('lw:air').defaultState;
  }

  private modelTextures(r: RawBlockDef, report: ValidationReport, where: string): string[] {
    const m = r.model;
    const need = (keys: string[]): string[] => {
      const out: string[] = [];
      for (const k of keys) {
        const t = m.textures?.[k] ?? (k === 'texture' ? m.texture : undefined);
        if (typeof t !== 'string' || t.length === 0) report.error(`${where}: model "${m.type}" needs texture "${k}"`);
        else out.push(t);
      }
      return out;
    };
    switch (m.type) {
      case 'none':
        return [];
      case 'cube':
      case 'slab': {
        const t = m.textures ?? {};
        const out: string[] = [];
        for (const face of FACE_KEYS) {
          const side = face !== 'top' && face !== 'bottom';
          const name = t[face] ?? (side ? t.side : undefined) ?? t.all;
          if (typeof name !== 'string') report.error(`${where}: no texture for face "${face}"`);
          else out.push(name);
        }
        return out;
      }
      case 'pillar':
        return need(['end', 'side']);
      case 'facing':
        return need(['front', 'side', 'top', 'bottom']);
      case 'machine':
        return need(['front', 'front_lit', 'side', 'top', 'bottom']);
      case 'chest':
        return need(['front', 'side', 'top', 'bottom', 'inside']);
      case 'bed':
        return need(['top_foot', 'top_head', 'side', 'bottom']);
      case 'farmland':
        return need(['top_dry', 'top_wet', 'side', 'bottom']);
      case 'crop': {
        const stages = (m as { stages?: unknown }).stages;
        if (!Array.isArray(stages) || stages.length === 0 || stages.length > 8 || stages.some((t) => typeof t !== 'string')) {
          report.error(`${where}: model "crop" needs "stages": 1..8 texture names`);
          return [];
        }
        return stages as string[];
      }
      case 'cross':
      case 'torch':
      case 'fluid':
        return need(['texture']);
      case 'lamp':
        return need(['off', 'on']);
      case 'piston':
        return need(['front', 'back', 'side', 'inner']);
      case 'observer':
        return need(['front', 'back', 'back_on', 'side']);
      case 'facing6':
        return need(['front', 'front_vertical', 'side', 'top']);
      default: {
        const keys = SHAPE_TEXTURES[m.type];
        if (!keys) return [];
        let out = need([...keys]);
        if (m.type === 'wire') out = out.flatMap((t) => Array.from({ length: WIRE_BRIGHTNESS }, (_, i) => `${t}_${i}`));
        if (m.textures?.item) out.push(m.textures.item);
        return out;
      }
    }
  }

  private faceLayers(r: RawBlockDef, layerOf: Map<string, number>): { layers: number[]; tints: number[] } {
    const t = r.model.textures ?? {};
    const tintSpec = r.model.tint;
    const layers: number[] = [];
    const tints: number[] = [];
    for (const face of FACE_KEYS) {
      const side = face !== 'top' && face !== 'bottom';
      const name = t[face] ?? (side ? t.side : undefined) ?? t.all!;
      layers.push(layerOf.get(name)!);
      let tintName = 'none';
      if (typeof tintSpec === 'string') tintName = tintSpec;
      else if (tintSpec) tintName = tintSpec[face] ?? (side ? tintSpec.side : undefined) ?? tintSpec.all ?? 'none';
      tints.push(TINT_NAMES[tintName] ?? TintType.None);
    }
    return { layers, tints };
  }

  private buildState(def: BlockDef, state: number, layerOf: Map<string, number>): void {
    const r = def.raw;
    const props = this.decodeProps(def, state - def.baseState);
    this.blockIndex[state] = def.index;
    this.stateStrings[state] =
      def.properties.length === 0 ? def.id : `${def.id}[${def.properties.map((p) => `${p.name}=${props[p.name]}`).join(',')}]`;
    this.renderLayer[state] = def.renderLayer;
    this.replaceable[state] = def.replaceable ? 1 : 0;
    this.cullSame[state] = def.cullSame ? 1 : 0;
    const switchesLight = def.modelType === 'machine' || def.modelType === 'lamp' || def.modelType === 'signal_torch';
    this.emission[state] = switchesLight ? (props.lit === 'true' ? (r.litLuminance ?? 13) : (r.luminance ?? 0)) : (r.luminance ?? 0);

    let kind: number = ModelKind.None;
    let boxes: readonly number[] = NO_BOXES;
    let outline: readonly number[] | null = null;
    let isFull = false;
    const singleTint = typeof r.model.tint === 'string' ? (TINT_NAMES[r.model.tint] ?? 0) : 0;

    switch (def.modelType) {
      case 'cube': {
        const { layers, tints } = this.faceLayers(r, layerOf);
        this.cubeModels[state] = { layers, tints, rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Cube;
        boxes = FULL_BOX;
        isFull = true;
        break;
      }
      case 'facing':
      case 'machine': {
        const t = r.model.textures!;
        const front = ['north', 'south', 'west', 'east'].indexOf(props.facing!) + 2;
        const frontTex = props.lit === 'true' ? t.front_lit! : t.front!;
        const layers = [0, 1, 2, 3, 4, 5].map((d) => layerOf.get(d === 0 ? t.bottom! : d === 1 ? t.top! : d === front ? frontTex : t.side!)!);
        this.cubeModels[state] = { layers, tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Cube;
        boxes = FULL_BOX;
        isFull = true;
        break;
      }
      case 'piston':
      case 'observer':
      case 'facing6': {
        const t = r.model.textures!;
        const L = (k: string): number => layerOf.get(t[k]!)!;
        const facing = props.facing!;
        let layers: number[];
        if (def.modelType === 'piston') layers = frontFaces(facing, L('front'), L('back'), L('side'));
        else if (def.modelType === 'observer') layers = frontFaces(facing, L('front'), L(props.powered === 'true' ? 'back_on' : 'back'), L('side'));
        else {
          const vertical = facing === 'up' || facing === 'down';
          layers = frontFaces(facing, L(vertical ? 'front_vertical' : 'front'), L('top'), L('side'));
          // Horizontal ones keep a plain top and bottom.
          if (!vertical) layers[0] = layers[1] = L('top');
        }
        this.cubeModels[state] = { layers, tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        if (def.modelType === 'piston' && props.extended === 'true') {
          const g = pistonBaseGeometry(facing, L('inner'), L('back'), L('side'));
          this.quadModels[state] = g.quads;
          kind = ModelKind.Quads;
          boxes = g.collision;
          break;
        }
        kind = ModelKind.Cube;
        boxes = FULL_BOX;
        isFull = true;
        break;
      }
      case 'lamp': {
        const t = r.model.textures!;
        const l = layerOf.get(props.lit === 'true' ? t.on! : t.off!)!;
        this.cubeModels[state] = { layers: [l, l, l, l, l, l], tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Cube;
        boxes = FULL_BOX;
        isFull = true;
        break;
      }
      case 'farmland': {
        const t = r.model.textures!;
        const top = layerOf.get(props.moist === 'true' ? t.top_wet! : t.top_dry!)!;
        const side = layerOf.get(t.side!)!;
        const bottom = layerOf.get(t.bottom!)!;
        const box: Box = { x0: 0, y0: 0, z0: 0, x1: 1, y1: 15 / 16, z1: 1 };
        this.quadModels[state] = boxQuads(box, [bottom, top, side, side, side, side], [0, 0, 0, 0, 0, 0]);
        this.cubeModels[state] = { layers: [bottom, top, side, side, side, side], tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Quads;
        boxes = [0, 0, 0, 1, 15 / 16, 1];
        break;
      }
      case 'crop': {
        const stages = (r.model as { stages?: string[] }).stages!;
        const age = Number(props.age);
        const tex = stages[Math.min(stages.length - 1, Math.floor((age * stages.length) / 8))]!;
        this.quadModels[state] = crossQuads(layerOf.get(tex)!, singleTint);
        kind = ModelKind.Quads;
        break;
      }
      case 'bed': {
        const t = r.model.textures!;
        const top = layerOf.get(props.part === 'head' ? t.top_head! : t.top_foot!)!;
        const side = layerOf.get(t.side!)!;
        const bottom = layerOf.get(t.bottom!)!;
        const box: Box = { x0: 0, y0: 0, z0: 0, x1: 1, y1: BED_HEIGHT, z1: 1 };
        this.quadModels[state] = boxQuads(box, [bottom, top, side, side, side, side], [0, 0, 0, 0, 0, 0]);
        // Icons and dropped items use the head's top on a cube.
        this.cubeModels[state] = { layers: [bottom, top, side, side, side, side], tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Quads;
        boxes = [0, 0, 0, 1, BED_HEIGHT, 1];
        break;
      }
      case 'chest': {
        // Kept as a cube model for icons and dropped items; the world draws it as an entity model.
        const t = r.model.textures!;
        const front = ['north', 'south', 'west', 'east'].indexOf(props.facing!) + 2;
        const layers = [0, 1, 2, 3, 4, 5].map((d) => layerOf.get(d === 0 ? t.bottom! : d === 1 ? t.top! : d === front ? t.front! : t.side!)!);
        this.cubeModels[state] = { layers, tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        this.chestInsideLayer[state] = layerOf.get(t.inside!)!;
        kind = ModelKind.None;
        boxes = CHEST_BOX;
        break;
      }
      case 'pillar': {
        const end = layerOf.get(r.model.textures!.end!)!;
        const side = layerOf.get(r.model.textures!.side!)!;
        const axis = props.axis;
        // Faces: Down, Up, North, South, West, East.
        const ends = axis === 'y' ? [0, 1] : axis === 'x' ? [4, 5] : [2, 3];
        const layers = [0, 1, 2, 3, 4, 5].map((d) => (ends.includes(d) ? end : side));
        // Sideways logs: turn the bark so its grain runs along the log.
        const rot = [0, 1, 2, 3, 4, 5].map((d) => {
          if (ends.includes(d) || axis === 'y') return 0;
          if (axis === 'x') return 1;
          return d === 0 || d === 1 ? 0 : 1;
        });
        this.cubeModels[state] = { layers, tints: [0, 0, 0, 0, 0, 0], rot };
        kind = ModelKind.Cube;
        boxes = FULL_BOX;
        isFull = true;
        break;
      }
      case 'slab': {
        const { layers, tints } = this.faceLayers(r, layerOf);
        if (props.half === 'double') {
          this.cubeModels[state] = { layers, tints, rot: [0, 0, 0, 0, 0, 0] };
          kind = ModelKind.Cube;
          boxes = FULL_BOX;
          isFull = true;
        } else {
          const box: Box = props.half === 'top' ? { x0: 0, y0: 0.5, z0: 0, x1: 1, y1: 1, z1: 1 } : { x0: 0, y0: 0, z0: 0, x1: 1, y1: 0.5, z1: 1 };
          this.quadModels[state] = boxQuads(box, layers, tints);
          kind = ModelKind.Quads;
          boxes = [box.x0, box.y0, box.z0, box.x1, box.y1, box.z1];
        }
        break;
      }
      case 'cross': {
        this.quadModels[state] = crossQuads(layerOf.get(r.model.texture!)!, singleTint);
        kind = ModelKind.Quads;
        break;
      }
      case 'torch': {
        const l = layerOf.get(r.model.texture!)!;
        const box: Box = { x0: 7 / 16, y0: 0, z0: 7 / 16, x1: 9 / 16, y1: 10 / 16, z1: 9 / 16 };
        // The torch texture is drawn as a 2px-wide column in the centre of the tile, so the
        // position-derived UVs of this box land exactly on it.
        this.quadModels[state] = boxQuads(box, [l, l, l, l, l, l], [0, 0, 0, 0, 0, 0]);
        kind = ModelKind.Quads;
        break;
      }
      case 'fluid': {
        const l = layerOf.get(r.model.texture!)!;
        this.cubeModels[state] = { layers: [l, l, l, l, l, l], tints: new Array<number>(6).fill(singleTint), rot: [0, 0, 0, 0, 0, 0] };
        kind = ModelKind.Fluid;
        this.fluid[state] = 1;
        break;
      }
      default: {
        if (!(def.modelType in SHAPE_PROPERTIES)) break;
        const layers: Record<string, number> = {};
        for (const [k, t] of Object.entries(r.model.textures ?? {})) {
          if (def.modelType === 'wire' && k !== 'item') for (let i = 0; i < WIRE_BRIGHTNESS; i++) layers[`${k}_${i}`] = layerOf.get(`${t}_${i}`)!;
          else layers[k] = layerOf.get(t)!;
        }
        if (r.model.texture) layers.texture = layerOf.get(r.model.texture)!;
        const g = shapeGeometry(def.modelType, props, layers);
        this.quadModels[state] = g.quads;
        // Solid-looking shapes show as a little cube in the inventory; flat ones as a sprite.
        if (def.modelType === 'stairs' || def.modelType === 'fence' || def.modelType === 'wall' || def.modelType === 'trapdoor') {
          const l = layers.texture!;
          this.cubeModels[state] = { layers: [l, l, l, l, l, l], tints: [0, 0, 0, 0, 0, 0], rot: [0, 0, 0, 0, 0, 0] };
        }
        if (layers.item !== undefined) this.iconLayers[state] = layers.item;
        kind = ModelKind.Quads;
        boxes = g.collision;
        outline = g.selection;
        break;
      }
    }

    this.modelKind[state] = kind;
    const collides = def.collision && boxes.length > 0;
    this.collision[state] = collides ? boxes : NO_BOXES;
    this.solid[state] = collides ? 1 : 0;
    this.fullCube[state] = collides && isFull ? 1 : 0;
    // Things you can target but not collide with (plants, torches) still need a selection box.
    this.selection[state] = outline
      ? outline
      : boxes.length > 0
        ? boxes
        : def.modelType === 'cross'
          ? [0.15, 0, 0.15, 0.85, 0.8, 0.85]
          : def.modelType === 'torch'
            ? [6 / 16, 0, 6 / 16, 10 / 16, 11 / 16, 10 / 16]
            : NO_BOXES;
    const opaque = isFull && def.renderLayer === RenderLayer.Opaque;
    this.opaque[state] = opaque ? 1 : 0;
    this.lightOpacity[state] = r.opacity ?? (opaque ? 15 : 0);
  }

  private decodeProps(def: BlockDef, local: number): Record<string, string> {
    const out: Record<string, string> = {};
    // The first property is the most significant "digit".
    for (let i = def.properties.length - 1; i >= 0; i--) {
      const p = def.properties[i]!;
      out[p.name] = p.values[local % p.values.length]!;
      local = Math.floor(local / p.values.length);
    }
    return out;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Queries                                                                                   */
  /* ---------------------------------------------------------------------------------------- */

  defOf(state: number): BlockDef {
    return this.defs.byIndex(this.blockIndex[state]!);
  }

  /** Default state of a block id; throws a clear error for unknown ids. */
  stateOf(id: string, props?: Readonly<Record<string, string>>): number {
    const def = this.defs.require(id);
    return props ? this.withProps(def.defaultState, props) : def.defaultState;
  }

  getProperty(state: number, name: string): string | undefined {
    const def = this.defOf(state);
    let local = state - def.baseState;
    for (let i = def.properties.length - 1; i >= 0; i--) {
      const p = def.properties[i]!;
      const v = local % p.values.length;
      if (p.name === name) return p.values[v];
      local = Math.floor(local / p.values.length);
    }
    return undefined;
  }

  /** Returns the state with the given property changed. Unknown names/values leave it unchanged. */
  withProperty(state: number, name: string, value: string): number {
    const def = this.defOf(state);
    let local = state - def.baseState;
    let stride = 1;
    for (let i = def.properties.length - 1; i >= 0; i--) {
      const p = def.properties[i]!;
      if (p.name === name) {
        const vi = p.values.indexOf(value);
        if (vi < 0) return state;
        const cur = Math.floor(local / stride) % p.values.length;
        local += (vi - cur) * stride;
        return def.baseState + local;
      }
      stride *= p.values.length;
    }
    return state;
  }

  withProps(state: number, props: Readonly<Record<string, string>>): number {
    for (const [k, v] of Object.entries(props)) state = this.withProperty(state, k, v);
    return state;
  }

  /** Stable textual form, e.g. `lw:alder_log[axis=x]`. This is what gets saved. */
  stateToString(state: number): string {
    return this.stateStrings[state] ?? 'lw:air';
  }

  /**
   * Parses the textual form. Returns -1 for unknown blocks so callers can apply a migration or
   * a visible fallback. Unknown or missing properties fall back to defaults, which keeps old
   * saves loadable when a block gains a property.
   */
  parseState(text: string): number {
    const cached = this.parseCache.get(text);
    if (cached !== undefined) return cached;
    let result = -1;
    const m = /^([a-z0-9_]+:[a-z0-9_/.]+)(?:\[([a-z0-9_=,]*)\])?$/.exec(text);
    if (m) {
      const def = this.defs.get(m[1]!);
      if (def) {
        result = def.defaultState;
        if (m[2]) {
          for (const pair of m[2].split(',')) {
            const eq = pair.indexOf('=');
            if (eq > 0) result = this.withProperty(result, pair.slice(0, eq), pair.slice(eq + 1));
          }
        }
      }
    }
    if (this.parseCache.size < 8192) this.parseCache.set(text, result);
    return result;
  }

  hasTag(state: number, tag: string): boolean {
    const bits = this.tagIndex.get(tag);
    return bits !== undefined && bits[this.blockIndex[state]!] === 1;
  }

  blocksWithTag(tag: string): BlockDef[] {
    const bits = this.tagIndex.get(tag);
    return bits ? this.defs.values().filter((d) => bits[d.index] === 1) : [];
  }

  tagNames(): string[] {
    return [...this.tagIndex.keys()].sort();
  }

  cubeModel(state: number): CubeModel | undefined {
    return this.cubeModels[state];
  }

  quadModel(state: number): readonly ModelQuad[] | undefined {
    return this.quadModels[state];
  }

  /** Flat list of boxes: [minX,minY,minZ,maxX,maxY,maxZ, ...] in block-local coordinates. */
  collisionBoxes(state: number): readonly number[] {
    return this.collision[state] ?? NO_BOXES;
  }

  selectionBoxes(state: number): readonly number[] {
    return this.selection[state] ?? NO_BOXES;
  }

  /**
   * Fingerprint of everything that affects runtime state numbering. Client and server compare
   * fingerprints during the handshake before exchanging numeric state ids.
   */
  fingerprint(): string {
    let h = 0x811c9dc5;
    for (let s = 0; s < this.stateCount; s++) {
      const str = this.stateStrings[s]!;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
      }
      h ^= 0x2c;
      h = Math.imul(h, 0x01000193);
    }
    return `${this.stateCount}-${(h >>> 0).toString(16)}`;
  }
}
