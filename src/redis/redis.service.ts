
import {
    Injectable,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

@Injectable()
export class RedisService
    implements OnModuleInit, OnModuleDestroy {
    private redis: Redis;

    constructor(private readonly configService: ConfigService) { }

    async onModuleInit() {
        this.redis = new Redis({
            host: this.configService.getOrThrow<string>('REDIS_HOST'),
            port: this.configService.getOrThrow<number>('REDIS_PORT'),
            username: this.configService.getOrThrow<string>('REDIS_USERNAME'),
            password: this.configService.getOrThrow<string>('REDIS_PASSWORD'),
            tls:
                this.configService.get<string>('REDIS_TLS') === 'true'
                    ? {}
                    : undefined,
        });

        this.redis.on('connect', () => {
            console.log('Redis connected successfully');
        });

        this.redis.on('error', (error) => {
            console.error('Redis connection error:', error.message);
        });

    }

    async onModuleDestroy() {
        if (this.redis) {
            await this.redis.quit();
        }
    }

    async get(key: string) {
        return this.redis.get(key);
    }

    async incr(key: string) {
        return this.redis.incr(key);
    }

    async set(key: string, value: string, ttl?: number) {
        if (ttl !== undefined) {

            if (!Number.isInteger(ttl) || ttl <= 0) {
                throw new Error('TTL must be a positive integer');
            }
            
            return this.redis.set(key, value, 'EX', ttl);
        }

        return this.redis.set(key, value);
    }

    async del(key: string) {
        return this.redis.del(key);
    }

    async acquireLock(
        key: string,
        token: string,
        ttl: number,
    ): Promise<boolean> {

        const result = await this.redis.set(
            key,
            token,
            'EX',
            ttl,
            'NX'
        )

        return result === 'OK';
    }


    async releaseLock(
        key: string,
        token: string,
    ): Promise<boolean> {

        const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end

    return 0
  `;

        const result = await this.redis.eval(
            script,
            1,
            key,
            token,
        );

        return result === 1;
    }


    async renewLock(
        key: string,
        token: string,
        ttl: number
    ): Promise<boolean> {

        const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("EXPIRE", KEYS[1], ARGV[2])
    end

    return 0
  `;

        const result = await this.redis.eval(
            script,
            1,
            key,
            token,
            ttl,
        );

        return result === 1;

    }


    async setCacheIfLockOwner(
        lockKey: string,
        cacheKey: string,
        token: string,
        value: string,
        ttl: number,
    ): Promise<boolean> {

        const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then 
      redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
    return 1
    end
    return 0
        `;

        const result = await this.redis.eval(
            script,
            2,
            lockKey,
            cacheKey,
            token,
            value,
            ttl,
        );

        return result === 1;
    }

    async getVersion(versionKey: string): Promise<string> {
        try {
            return (await this.get(versionKey)) ?? '1';
        } catch (error) {
            console.error(`Error reading Redis version key ${versionKey}:`, error);
            return '1';
        }
    }

    async bumpVersion(versionKey: string): Promise<void> {
        try {
            await this.incr(versionKey);
        } catch (error) {
            console.error(`Error incrementing Redis version key ${versionKey}:`, error);
        }
    }

    async deleteKey(key: string): Promise<void> {
        try {
            await this.del(key);
        } catch (error) {
            console.error(`Error deleting Redis key ${key}:`, error);
        }
    }

    async buildVersionedKey(
        prefix: string,
        versionKey: string,
        payload?: unknown,
    ): Promise<string> {
        const version = await this.getVersion(versionKey);
        if (payload === undefined) {
            return `${prefix}:v${version}`;
        }
        return `${prefix}:v${version}:${JSON.stringify(payload)}`;
    }

    async getOrSetWithLock<T>(
        cacheKey: string,
        ttl: number,
        fetcher: () => Promise<T>,
    ): Promise<T> {
        try {
            const cachedData = await this.get(cacheKey);
            if (cachedData) {
                return JSON.parse(cachedData) as T;
            }
        } catch (error) {
            console.error(`Redis get failed for ${cacheKey}, falling back to DB:`, error);
            return fetcher();
        }

        const lockKey = `lock:${cacheKey}`;
        const token = randomUUID();
        let lockAcquired = false;

        try {
            for (let i = 0; i < 30; i++) {
                lockAcquired = await this.acquireLock(lockKey, token, 10);
                if (lockAcquired) {
                    break;
                }

                await this.sleep(100);

                const cachedAfterWait = await this.get(cacheKey);
                if (cachedAfterWait) {
                    return JSON.parse(cachedAfterWait) as T;
                }
            }
        } catch (error) {
            console.error(`Redis lock failed for ${cacheKey}, falling back to DB:`, error);
            return fetcher();
        }

        if (!lockAcquired) {
            return fetcher();
        }

        const renewalInterval = setInterval(() => {
            void this.renewLock(lockKey, token, 10).catch((error) => {
                console.error(`Lock renewal failed for ${lockKey}:`, error);
            });
        }, 5000);

        try {
            const cachedAfterLock = await this.get(cacheKey);
            if (cachedAfterLock) {
                return JSON.parse(cachedAfterLock) as T;
            }

            const response = await fetcher();

            await this.setCacheIfLockOwner(
                lockKey,
                cacheKey,
                token,
                JSON.stringify(response),
                ttl,
            );

            return response;
        } finally {
            clearInterval(renewalInterval);
            try {
                await this.releaseLock(lockKey, token);
            } catch (error) {
                console.error(`Failed to release lock ${lockKey}:`, error);
            }
        }
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}
