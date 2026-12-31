import { publishedTime, type PublishedObject } from "../../published";
import { computed, toValue, type MaybeRefOrGetter } from "vue";

export function sortByPublished<T extends PublishedObject>(
  objects: MaybeRefOrGetter<T[]>,
) {
  return computed(() =>
    toValue(objects).toSorted((a, b) => publishedTime(b) - publishedTime(a)),
  );
}

export function groupAdjacentBy<T>(
  objects: MaybeRefOrGetter<T[]>,
  isGroupMember: (group: T[], item: T) => boolean,
) {
  return computed(() => {
    const grouped: T[][] = [];

    for (const item of toValue(objects)) {
      const lastGroup = grouped.at(-1);
      if (lastGroup && isGroupMember(lastGroup, item)) {
        lastGroup.push(item);
      } else {
        grouped.push([item]);
      }
    }

    return grouped;
  });
}
