import path from 'node:path';
import { prepare } from './check-publication.mjs';

console.log(JSON.stringify(prepare(process.cwd(), path.resolve('publication-ready'))));
