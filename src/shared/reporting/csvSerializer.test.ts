import { describe, expect, it } from 'vitest';
import { serializeToCsv } from './csvSerializer.js';

describe('csvSerializer', () => {
  it('escapes commas, quotes, and neutralizes spreadsheet formula injection', () => {
    const csv = serializeToCsv(
      ['name', 'notes'],
      [
        { name: 'Alice, Jr.', notes: 'Said "great service"' },
        { name: '=CMD()', notes: '+447700900000' },
      ]
    );

    expect(csv).toBe(
      [
        'name,notes',
        '"Alice, Jr.","Said ""great service"""',
        '\'=CMD(),\'+447700900000',
      ].join('\r\n')
    );
  });
});