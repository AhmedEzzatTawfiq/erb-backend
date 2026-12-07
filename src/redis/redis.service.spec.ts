import { ConfigService } from '@nestjs/config';
import { RedisService } from './redis.service';

describe('RedisService cache helpers', () => {
  let service: RedisService;
  let mockRedis: {
    get: jest.Mock;
    set: jest.Mock;
    incr: jest.Mock;
    del: jest.Mock;
    eval: jest.Mock;
  };

  beforeEach(() => {
    const configService = {
      getOrThrow: jest.fn(),
      get: jest.fn(),
    } as unknown as ConfigService;

    service = new RedisService(configService);
    mockRedis = {
      get: jest.fn(),
      set: jest.fn(),
      incr: jest.fn(),
      del: jest.fn(),
      eval: jest.fn(),
    };
    (service as unknown as { redis: typeof mockRedis }).redis = mockRedis;
  });

  it('returns cached value immediately on cache hit', async () => {
    mockRedis.get.mockResolvedValue(JSON.stringify({ items: [1, 2] }));
    const fetcher = jest.fn();

    const result = await service.getOrSetWithLock('test:key', 300, fetcher);

    expect(result).toEqual({ items: [1, 2] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('acquires lock, calls fetcher, and caches result on cache miss', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.eval.mockResolvedValue(1);
    const fetcher = jest.fn().mockResolvedValue({ ok: true });

    const result = await service.getOrSetWithLock('test:key', 300, fetcher);

    expect(result).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledWith(
      'lock:test:key',
      expect.any(String),
      'EX',
      10,
      'NX',
    );
    expect(mockRedis.eval).toHaveBeenCalledTimes(2);
  });

  it('falls back to fetcher if Redis get fails', async () => {
    mockRedis.get.mockRejectedValue(new Error('Redis down'));
    const fetcher = jest.fn().mockResolvedValue({ fallback: true });

    const result = await service.getOrSetWithLock('test:key', 300, fetcher);

    expect(result).toEqual({ fallback: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('builds versioned keys and defaults missing version to 1', async () => {
    mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce('4');

    const key1 = await service.buildVersionedKey('products:list', 'products:version', { page: 1 });
    const key2 = await service.buildVersionedKey('products:list', 'products:version', { page: 2 });

    expect(key1).toBe('products:list:v1:{"page":1}');
    expect(key2).toBe('products:list:v4:{"page":2}');
  });

  it('bumps version and deletes keys safely without throwing on Redis error', async () => {
    mockRedis.incr.mockRejectedValue(new Error('Redis down'));
    mockRedis.del.mockRejectedValue(new Error('Redis down'));

    await expect(service.bumpVersion('products:version')).resolves.toBeUndefined();
    await expect(service.deleteKey('categories:all')).resolves.toBeUndefined();
  });
});
