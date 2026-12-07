import { withRequestedFestivalId } from './festival-alias-response';

describe('withRequestedFestivalId', () => {
  const canonical = { id: 'fst_b671aed7598b2e50', name: '히어로 락' };

  it('answers an alias request with the requested ID and canonical content', () => {
    expect(withRequestedFestivalId(canonical, 'fst_e16965e1733d5d83')).toEqual({
      id: 'fst_e16965e1733d5d83',
      name: '히어로 락',
    });
  });

  it('also answers live and official news with the requested festivalId', () => {
    expect(
      withRequestedFestivalId(
        { festivalId: 'fst_b671aed7598b2e50', serverAt: 'x' },
        'fst_e16965e1733d5d83',
      ),
    ).toEqual({ festivalId: 'fst_e16965e1733d5d83', serverAt: 'x' });
  });

  it('keeps canonical and unrelated documents unchanged', () => {
    expect(withRequestedFestivalId(canonical, 'fst_b671aed7598b2e50')).toBe(
      canonical,
    );
    const other = { id: 'fst_0123456789abcdef' };
    expect(withRequestedFestivalId(other, 'fst_e16965e1733d5d83')).toBe(other);
  });
});
