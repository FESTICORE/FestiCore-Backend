import { canonicalFestivalId } from '../../../scripts/festival-aliases.cjs';

describe('festival aliases', () => {
  it('links the Hero Rock general ticket to the festival with the official timetable', () => {
    expect(canonicalFestivalId('fst_e16965e1733d5d83')).toBe(
      'fst_b671aed7598b2e50',
    );
    expect(canonicalFestivalId('fst_b671aed7598b2e50')).toBe(
      'fst_b671aed7598b2e50',
    );
  });
});
