/** Expected playlist access decisions, separate from failures in storage or metadata providers. */
export class PlaylistAccessError extends Error {
  readonly status: 403 | 404;
  readonly statusCode: 403 | 404;

  constructor(reason: 'Playlist not found' | 'User permissions not found' | 'Forbidden') {
    super(reason);
    this.status = this.statusCode = reason === 'Forbidden' ? 403 : 404;
  }
}
