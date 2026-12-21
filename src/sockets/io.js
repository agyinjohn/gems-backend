/**
 * The socket.io server, for code outside a request (services, scheduled jobs)
 * that needs to push something to a signed-in user.
 */
let io = null;

module.exports = {
  setIO: (server) => { io = server; },
  getIO: () => io,
  /** Each signed-in staff socket joins this room on connect. */
  userRoom: (userId) => `user_${userId}`,
};
