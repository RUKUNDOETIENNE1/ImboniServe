// CommonJS-compatible stand-in for the ESM-only `nanoid` package so Jest
// (which does not transform node_modules ESM) can load modules that import it.
import { randomBytes } from 'crypto'

export const urlAlphabet = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict'

export function customAlphabet(alphabet: string, defaultSize: number = 21) {
  return (size: number = defaultSize): string => {
    const bytes = randomBytes(size)
    let id = ''
    for (let i = 0; i < size; i++) {
      id += alphabet[bytes[i] % alphabet.length]
    }
    return id
  }
}

export function nanoid(size: number = 21): string {
  return customAlphabet(urlAlphabet, size)()
}
