async function authenticateLogin({ query, comparePassword, email, password }) {
  const [accounts] = await query(
    `SELECT id, name, email, password_hash, is_active
     FROM users
     WHERE email = ?
     LIMIT 1`,
    [email]
  );
  const account = accounts[0];
  if (!account || !account.is_active || !(await comparePassword(password, account.password_hash))) {
    return { type: 'invalid-credentials' };
  }

  const [memberships] = await query(
    `SELECT sm.shop_id, sm.role, s.shop_code, s.shop_name
     FROM shop_members sm
     JOIN shops s ON s.id = sm.shop_id
     WHERE sm.user_id = ? AND sm.status = 'ACTIVE'
     ORDER BY sm.created_at, sm.id
     LIMIT 1`,
    [account.id]
  );
  const membership = memberships[0];
  if (!membership) return { type: 'no-active-shop' };

  return {
    type: 'authenticated',
    user: {
      id: account.id,
      name: account.name,
      email: account.email,
      ...membership,
    },
  };
}

module.exports = { authenticateLogin };
