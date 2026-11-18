/**
 * Registries map stable string identifiers ("lw:stone") to definitions.
 *
 * The numeric index of an entry is a runtime detail: it may differ between builds and must never
 * be written to disk. Saves and network handshakes always go through the string identifier.
 */
import { GameError } from './errors.ts';

const ID_PATTERN = /^[a-z0-9_]+:[a-z0-9_/.]+$/;
export const MAX_ID_LENGTH = 96;

export const isValidId = (id: unknown): id is string =>
  typeof id === 'string' && id.length <= MAX_ID_LENGTH && ID_PATTERN.test(id);

export interface Identified {
  readonly id: string;
}

export class Registry<T extends Identified> {
  readonly name: string;
  private readonly byId = new Map<string, number>();
  private readonly items: T[] = [];
  private frozen = false;

  constructor(name: string) {
    this.name = name;
  }

  register(item: T): number {
    if (this.frozen) {
      throw new GameError(`Registry "${this.name}" is frozen; cannot register "${item.id}"`, {
        subsystem: 'registry',
        code: 'registry.frozen',
        severity: 'fatal',
        context: { registry: this.name, id: item.id },
        recovery: 'Register content during startup, before the registry is frozen.',
      });
    }
    if (!isValidId(item.id)) {
      throw new GameError(`Invalid identifier "${String(item.id)}" in registry "${this.name}"`, {
        subsystem: 'registry',
        code: 'registry.invalid_id',
        severity: 'fatal',
        context: { registry: this.name, id: item.id },
        recovery: 'Identifiers must look like "namespace:path" using lowercase letters, digits and underscores.',
      });
    }
    if (this.byId.has(item.id)) {
      throw new GameError(`Duplicate identifier "${item.id}" in registry "${this.name}"`, {
        subsystem: 'registry',
        code: 'registry.duplicate_id',
        severity: 'fatal',
        context: { registry: this.name, id: item.id },
        recovery: 'Every definition needs a unique identifier.',
      });
    }
    const index = this.items.length;
    this.items.push(item);
    this.byId.set(item.id, index);
    return index;
  }

  freeze(): void {
    this.frozen = true;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  get size(): number {
    return this.items.length;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get(id: string): T | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.items[i];
  }

  /** A missing required entry is a startup failure with a clear diagnostic, never a silent default. */
  require(id: string): T {
    const item = this.get(id);
    if (!item) {
      throw new GameError(`Unknown ${this.name} identifier "${id}"`, {
        subsystem: 'registry',
        code: 'registry.missing_entry',
        severity: 'fatal',
        context: { registry: this.name, id },
        recovery: `Define "${id}" or fix the reference to it.`,
      });
    }
    return item;
  }

  indexOf(id: string): number {
    return this.byId.get(id) ?? -1;
  }

  byIndex(index: number): T {
    const item = this.items[index];
    if (!item) {
      throw new GameError(`Index ${index} out of range in registry "${this.name}"`, {
        subsystem: 'registry',
        code: 'registry.bad_index',
        context: { registry: this.name, index },
      });
    }
    return item;
  }

  values(): readonly T[] {
    return this.items;
  }

  ids(): string[] {
    return this.items.map((i) => i.id);
  }
}
