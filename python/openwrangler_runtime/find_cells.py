"""Row-major navigation over the matching cells of one resolved grid view."""

from __future__ import annotations

from array import array
from bisect import bisect_left, bisect_right
from collections.abc import Sequence
from dataclasses import dataclass

Cell = tuple[int, int]


@dataclass(frozen=True, slots=True)
class FindMatches:
    """Matches as ``(schema position, sorted matching row indices)`` pairs in ascending position."""

    rows: int
    columns: tuple[tuple[int, array[int]], ...]
    count: int

    @classmethod
    def from_row_indices(
        cls,
        rows: int,
        positions: Sequence[int],
        indices: Sequence[Sequence[int] | None],
    ) -> FindMatches:
        columns: list[tuple[int, array[int]]] = []
        total = 0
        for position, matched in sorted(zip(positions, indices, strict=True), key=lambda item: item[0]):
            if not matched:
                continue
            arr = array("Q", matched)
            columns.append((position, arr))
            total += len(arr)
        return cls(rows, tuple(columns), total)

    @classmethod
    def from_masks(cls, positions: Sequence[int], masks: Sequence[bytes | None]) -> FindMatches:
        rows = 0
        columns: list[tuple[int, array[int]]] = []
        total = 0
        for position, mask in sorted(zip(positions, masks, strict=True), key=lambda item: item[0]):
            if mask is None:
                continue
            rows = max(rows, len(mask))
            matched = array("Q")
            cursor = mask.find(b"1")
            while cursor != -1:
                matched.append(cursor)
                cursor = mask.find(b"1", cursor + 1)
            if matched:
                columns.append((position, matched))
                total += len(matched)
        return cls(rows, tuple(columns), total)

    def step(self, start: Cell | None, *, backward: bool, inclusive: bool) -> Cell | None:
        """Return the next or previous match from ``start``, wrapping around the view."""
        if not self.columns:
            return None
        if start is not None:
            cell = (min(start[0], self.rows), start[1])
            found = self._before(cell, inclusive) if backward else self._after(cell, inclusive)
            if found is not None:
                return found
        if backward:
            return max((rows[-1], position) for position, rows in self.columns)
        return min((rows[0], position) for position, rows in self.columns)

    def ordinal(self, cell: Cell) -> int:
        """Return the one-based position of a matching cell among all matches."""
        row, column = cell
        total = 0
        for position, rows in self.columns:
            idx = bisect_left(rows, row)
            total += idx
            if position <= column and idx < len(rows) and rows[idx] == row:
                total += 1
        return total

    def _after(self, start: Cell, inclusive: bool) -> Cell | None:
        row, column = start
        best_same: int | None = None
        best_later: Cell | None = None
        for position, rows in self.columns:
            if position > column or (inclusive and position == column):
                idx = bisect_left(rows, row)
                if idx < len(rows):
                    candidate_row = rows[idx]
                    if candidate_row == row:
                        if best_same is None or position < best_same:
                            best_same = position
                    elif best_same is None:
                        candidate = (candidate_row, position)
                        if best_later is None or candidate < best_later:
                            best_later = candidate
            elif best_same is None:
                idx = bisect_right(rows, row)
                if idx < len(rows):
                    candidate = (rows[idx], position)
                    if best_later is None or candidate < best_later:
                        best_later = candidate
        return (row, best_same) if best_same is not None else best_later

    def _before(self, start: Cell, inclusive: bool) -> Cell | None:
        row, column = start
        best_same: int | None = None
        best_earlier: Cell | None = None
        for position, rows in self.columns:
            if position < column or (inclusive and position == column):
                idx = bisect_right(rows, row) - 1
                if idx >= 0:
                    candidate_row = rows[idx]
                    if candidate_row == row:
                        if best_same is None or position > best_same:
                            best_same = position
                    elif best_same is None:
                        candidate = (candidate_row, position)
                        if best_earlier is None or candidate > best_earlier:
                            best_earlier = candidate
            elif best_same is None:
                idx = bisect_left(rows, row) - 1
                if idx >= 0:
                    candidate = (rows[idx], position)
                    if best_earlier is None or candidate > best_earlier:
                        best_earlier = candidate
        return (row, best_same) if best_same is not None else best_earlier
