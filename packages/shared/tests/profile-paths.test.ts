import { describe, expect, test } from 'bun:test';
import { PROFILE_PATH_MARKER, replaceLocalPaths } from '../src/profile-paths.ts';

describe('replaceLocalPaths (J17 (a))', () => {
  test('exports the canonical path marker', () => {
    expect(PROFILE_PATH_MARKER).toBe('<path>');
  });

  test('replaces local paths in pinned examples and preserves non-paths', () => {
    expect(replaceLocalPaths('Read(/Users/x/**)')).toBe('Read(<path>)');
    expect(replaceLocalPaths('Bash(cat ~/notes.txt)')).toBe('Bash(cat <path>)');
    expect(replaceLocalPaths('--add-dir=/tmp/x')).toBe('--add-dir=<path>');
    expect(replaceLocalPaths('Edit(//abs/**)')).toBe('Edit(<path>)');
    expect(replaceLocalPaths('Bash(npm run test)')).toBe('Bash(npm run test)');
    expect(replaceLocalPaths('WebFetch(domain:example.com)')).toBe('WebFetch(domain:example.com)');
    expect(replaceLocalPaths('https://host/a')).toBe('https:<path>');
  });

  test('handles start-of-string, delimiters, quotes, and consecutive paths', () => {
    expect(replaceLocalPaths('/Users/x/file')).toBe('<path>');
    expect(replaceLocalPaths('~/config/settings.json')).toBe('<path>');
    expect(replaceLocalPaths('"/tmp/a","/tmp/b"')).toBe('"<path>","<path>"');
    expect(replaceLocalPaths("'/tmp/a' '/tmp/b'")).toBe("'<path>' '<path>'");
    expect(replaceLocalPaths('Read(/a,/b)')).toBe('Read(<path>,<path>)');
    expect(replaceLocalPaths('Bash(cat ~/a /b/c)')).toBe('Bash(cat <path> <path>)');
  });
});
