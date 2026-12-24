import { Material } from "three";

/**
 * Keeps shader programs alive between two casts of an effect.
 *
 * Three drops a program with the last material that uses it, and the next cast
 * would compile it again. A retired material is therefore not disposed but
 * kept, a few per key, until newer ones push it out or the cache is disposed.
 */
export class ThreeProgramCache {
  private readonly retired = new Map<string, Material[]>();
  private disposed = false;

  constructor(
    private readonly perKey = 2,
    private readonly maxKeys = 512,
  ) {}

  /**
   * `material.dispose()` retires it from now on. The key says which materials
   * stand in for each other: same source, same state, same way to be drawn.
   */
  adopt(material: Material, key: string): void {
    let done = false;
    material.dispose = () => {
      if (done) return;
      done = true;
      this.retire(material, `${key}|${material.customProgramCacheKey()}`);
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const list of this.retired.values()) list.forEach(disposeMaterial);
    this.retired.clear();
  }

  private retire(material: Material, key: string): void {
    if (this.disposed) return disposeMaterial(material);
    const list = this.retired.get(key) ?? [];
    list.push(material);
    // The first one stays longest in use, so keep the newest at the end.
    while (list.length > this.perKey) disposeMaterial(list.shift()!);
    this.retired.delete(key);
    this.retired.set(key, list);
    if (this.retired.size > this.maxKeys) {
      const [oldest, materials] = this.retired.entries().next().value!;
      materials.forEach(disposeMaterial);
      this.retired.delete(oldest);
    }
  }
}

function disposeMaterial(material: Material): void {
  Material.prototype.dispose.call(material);
}
