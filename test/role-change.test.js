const assert = require("node:assert/strict");
const test = require("node:test");
const { commands } = require("../src/commands");
const { replaceRole } = require("../src/role-change");

function createMember(assignedRoles, failRemoveRoleId = null) {
  const cachedRoles = new Set(assignedRoles);
  return {
    roles: {
      cache: { has: (roleId) => cachedRoles.has(roleId) },
      add: async (role) => {
        assignedRoles.add(role.id);
        return createMember(assignedRoles, failRemoveRoleId);
      },
      remove: async (role) => {
        if (role.id === failRemoveRoleId) throw new Error("cannot remove role");
        assignedRoles.delete(role.id);
        return createMember(assignedRoles, failRemoveRoleId);
      },
    },
  };
}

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
  const newRole = { id: "rank-new", name: "Nowa ranga" };
  const member = createMember(assignedRoles);

  const updatedMember = await replaceRole(member, oldRole, newRole, "Awans");

  assert.deepEqual([...assignedRoles], ["rank-new"]);
  assert.equal(member.roles.cache.has(newRole.id), false);
  assert.equal(updatedMember.roles.cache.has(newRole.id), true);
  assert.equal(updatedMember.roles.cache.has(oldRole.id), false);
});

test("rank replacement rolls back the new role if the old role cannot be removed", async () => {
  const assignedRoles = new Set(["rank-old"]);
  const oldRole = { id: "rank-old" };
  const newRole = { id: "rank-new", name: "Nowa ranga" };
  const member = createMember(assignedRoles, oldRole.id);

  await assert.rejects(replaceRole(member, oldRole, newRole, "Degradacja"), /cannot remove role/);
  assert.deepEqual([...assignedRoles], ["rank-old"]);
});
