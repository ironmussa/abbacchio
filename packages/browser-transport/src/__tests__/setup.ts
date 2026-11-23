// The transport runs in a browser: give the tests window, document and the
// rest of the DOM globals before any module under test is loaded.
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

// happy-dom has no document.images, which every browser has and the memory
// profiler reads.
if (!('images' in document)) {
  Object.defineProperty(document, 'images', {
    configurable: true,
    get: () => document.getElementsByTagName('img'),
  });
}
