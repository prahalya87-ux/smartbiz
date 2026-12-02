const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { authenticateLogin } = require('./loginAuthentication');

const account = {
  id: 7,
  name: 'Demo User',
  email: 'demo@example.com',
  password_hash: 'stored-hash',
  is_active: 1,
};

function createQuery({ accounts = [account], memberships = [] } = {}) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return [sql.includes('FROM users') ? accounts : memberships];
  };
  return { query, calls };
}

describe('login authentication', () => {
  it('authenticates with a valid password and active shop membership', async () => {
    const membership = {
      shop_id: 'shop-1',
      role: 'ADMIN',
      shop_code: 'SBZ-123',
      shop_name: 'Demo Shop',
    };
    const { query } = createQuery({ memberships: [membership] });

    const result = await authenticateLogin({
      query,
      comparePassword: async (password, hash) => password === 'valid-password' && hash === 'stored-hash',
      email: account.email,
      password: 'valid-password',
    });

    assert.deepEqual(result, {
      type: 'authenticated',
      user: {
        id: account.id,
        name: account.name,
        email: account.email,
        ...membership,
      },
    });
  });

  it('does not misreport a valid password as wrong when no active shop exists', async () => {
    const { query, calls } = createQuery();

    const result = await authenticateLogin({
      query,
      comparePassword: async () => true,
      email: account.email,
      password: 'valid-password',
    });

    assert.deepEqual(result, { type: 'no-active-shop' });
    assert.equal(calls.length, 2);
  });

  it('rejects invalid credentials without looking up shop membership', async () => {
    const { query, calls } = createQuery();

    const result = await authenticateLogin({
      query,
      comparePassword: async () => false,
      email: account.email,
      password: 'wrong-password',
    });

    assert.deepEqual(result, { type: 'invalid-credentials' });
    assert.equal(calls.length, 1);
  });

  it('rejects inactive accounts before checking the password', async () => {
    const { query, calls } = createQuery({ accounts: [{ ...account, is_active: 0 }] });
    let passwordChecked = false;

    const result = await authenticateLogin({
      query,
      comparePassword: async () => {
        passwordChecked = true;
        return true;
      },
      email: account.email,
      password: 'valid-password',
    });

    assert.deepEqual(result, { type: 'invalid-credentials' });
    assert.equal(passwordChecked, false);
    assert.equal(calls.length, 1);
  });
});
