import { describe, expect, it } from 'vitest';
import { TEMP_FIELD, tempField } from './aliases.js';

describe('tempField', () => {
  it('should name one field under the temporary one, however many dots the path it reads has', () => {
    expect(tempField('nulls', 'kind.public.at').split('.')).toEqual([TEMP_FIELD, 'nulls_kind_opublic_oat']);
  });

  it('should keep two paths apart that differ only in a dot and an underscore', () => {
    expect(tempField('nulls', 'kind.public')).not.toBe(tempField('nulls', 'kind_public'));
    expect(tempField('nulls', 'a_.b')).not.toBe(tempField('nulls', 'a._b'));
  });
});
