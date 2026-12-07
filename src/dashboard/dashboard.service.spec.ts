import { DashboardService } from './dashboard.service';
import { OrderStatus } from '../orders/enums/order-status.enum';
import { InvoiceStatus } from '../invoices/enums/invoice-status.enum';
import { RedisService } from '../redis/redis.service';

describe('DashboardService', () => {
  it('computes overview from repositories via Redis cache wrapper', async () => {
    const orderQueryBuilder = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ totalSales: '1500.50', totalOrders: '12' }),
      getRawMany: jest.fn().mockResolvedValue([{ month: 5, totalSales: '1500.50', ordersCount: 12 }]),
      getMany: jest.fn().mockResolvedValue([
        {
          id: 'ord-1234',
          customer: { companyName: 'Acme Corp' },
          totalAmount: 250,
          status: OrderStatus.PENDING,
          orderDate: '2026-05-10',
        },
      ]),
    };

    const invoiceQueryBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ revenueMTD: '900.00' }),
    };

    const orderRepo = {
      createQueryBuilder: jest.fn(() => orderQueryBuilder),
      count: jest.fn().mockResolvedValue(3),
    } as any;

    const invoiceRepo = {
      createQueryBuilder: jest.fn(() => invoiceQueryBuilder),
    } as any;

    const customerRepo = {
      count: jest.fn().mockResolvedValue(8),
    } as any;

    const productRepo = {
      count: jest.fn().mockResolvedValue(20),
    } as any;

    const redisService = {
      buildVersionedKey: jest.fn().mockResolvedValue('dashboard:overview:v1'),
      getOrSetWithLock: jest.fn((_k, _ttl, fetcher) => fetcher()),
    } as unknown as RedisService;

    const service = new DashboardService(
      orderRepo,
      invoiceRepo,
      customerRepo,
      productRepo,
      redisService,
    );

    const result = await service.getOverview();

    expect(redisService.buildVersionedKey).toHaveBeenCalledWith(
      'dashboard:overview',
      'dashboard:version',
    );
    expect(redisService.getOrSetWithLock).toHaveBeenCalledWith(
      'dashboard:overview:v1',
      120,
      expect.any(Function),
    );
    expect(result.totals).toEqual({
      totalSales: 1500.5,
      totalOrders: 12,
      pendingOrders: 3,
      totalCustomers: 8,
      totalProducts: 20,
      revenueMTD: 900,
    });
    expect(result.monthly).toEqual([{ month: 5, totalSales: 1500.5, ordersCount: 12 }]);
    expect(result.recentActivities).toEqual([
      {
        id: 'ord-1234',
        customerName: 'Acme Corp',
        totalAmount: 250,
        status: OrderStatus.PENDING,
        orderDate: '2026-05-10',
      },
    ]);
    expect(invoiceQueryBuilder.where).toHaveBeenCalledWith('invoice.status = :status', {
      status: InvoiceStatus.PAID,
    });
  });
});
