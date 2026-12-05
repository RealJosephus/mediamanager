import { addPerson } from './people.js';
import { clrTrim } from './whitespace.js';
import type { MetadataPerson } from './contracts.js';

const nullListError = () => new TypeError('Native music artist list is null.');

interface AlbumArtists { AlbumArtists?: readonly (string | null)[] | null; Artists?: readonly (string | null)[] | null }
export async function afterAlbumMetadataRefresh<Item extends AlbumArtists>(item: Item, updatePeople: (item: Item, people: MetadataPerson[]) => unknown) {
  const albumArtists = item.AlbumArtists, artists = item.Artists;
  if (albumArtists == null) throw nullListError();
  if (!albumArtists.length) {
    if (artists == null) throw nullListError();
    if (!artists.length) return;
  }
  const people: MetadataPerson[] = [];
  for (const name of albumArtists) if (name != null && clrTrim(name) !== '') {
    addPerson(people, { Name: name, Type: 'AlbumArtist' });
  }
  if (artists == null) throw nullListError();
  for (const name of artists) if (name != null && clrTrim(name) !== '') {
    addPerson(people, { Name: name, Type: 'Artist' });
  }
  await updatePeople(item, people);
}
