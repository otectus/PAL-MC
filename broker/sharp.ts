/** The image library, loaded with the first image: most runs of PAL never open one, and it holds about 14 MiB. */
import { createRequire } from 'node:module';
import type Sharp from 'sharp';

type Library = typeof Sharp;
let library: Library | undefined;
const load = (): Library => library ??= createRequire(import.meta.url)('sharp') as Library;
const sharp = new Proxy(function () {} as unknown as Library, {
  apply: (_target, _self, args) => Reflect.apply(load(), undefined, args),
  get: (_target, name) => Reflect.get(load(), name),
});
export default sharp;
