const assert = require("node:assert/strict");
const test = require("node:test");
const { commands } = require("../src/commands");
const { replaceRole } = require("../src/role-change");

test("/awansdegrad accepts current and next rank options", () => {
  const command = commands.find(({ name }) => name === "awansdegrad");
  const roleOptions = command.options.filter(({ type }) => type === 8);

  assert.deepEqual(
    roleOptions.map(({ name, required }) => ({ name, required })),
    [
      { name: "z_roli", required: true },
      { name: "na_role", required: true },
    ],
  );
});

test("rank replacement adds the new role and removes the current role", async () => {
  const assignedRoles = new Set(["rank-old"]);
  const oldRole = { id: "rank-old" };
  const newRole = { id: "rank-new" };
  const member = {
    roles: {
      cache: { has: (roleId) => assignedRoles.has(roleId) },
      add: async (role) => assignedRoles.add(role.id),
      remove: async (role) => assignedRoles.delete(role.id),
    },
  };

  await replaceRole(member, oldRole, newRole, "Awans");

  assert.deepEqual([...assignedRoles], ["rank-new"]);
});

test("rank replacement rolls back the new role if the old role cannot be removed", async () => {
  const assignedRoles = new Set(["rank-old"]);
  const failure = new Error("cannot remove old role");
  const oldRole = { id: "rank-old" };
  const newRole = { id: "rank-new" };
  const member = {
    roles: {
      cache: { has: (roleId) => assignedRoles.has(roleId) },
      add: async (role) => assignedRoles.add(role.id),
      remove: async (role) => {
        if (role.id === oldRole.id) throw failure;
        assignedRoles.delete(role.id);
      },
    },
  };

  await assert.rejects(replaceRole(member, oldRole, newRole, "Degradacja"), failure);
  assert.deepEqual([...assignedRoles], ["rank-old"]);
});
