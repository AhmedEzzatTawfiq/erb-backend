import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Order } from '../orders/entities/order.entity';
import { OrderStatus } from '../orders/enums/order-status.enum';
import { Invoice } from '../invoices/entities/invoice.entity';
import { InvoiceStatus } from '../invoices/enums/invoice-status.enum';
import { Customer } from '../customers/entities/customer.entity';
import { Product } from '../products/entities/product.entity';
import { RedisService } from '../redis/redis.service';

export interface DashboardOverviewResponse {
  totals: {
    totalSales: number;
    totalOrders: number;
    pendingOrders: number;
    totalCustomers: number;
    totalProducts: number;
    revenueMTD: number;
  };
  monthly: Array<{
    month: number;
    totalSales: number;
    ordersCount: number;
  }>;
  recentActivities: Array<{
    id: string;
    customerName: string;
    totalAmount: number;
    status: string;
    orderDate: Date | string;
  }>;
}

@Injectable()
export class DashboardService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,

    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,

    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,

    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,

    private readonly redisService: RedisService,
  ) {}

  async getOverview(): Promise<DashboardOverviewResponse> {
    const cacheKey = await this.redisService.buildVersionedKey(
      'dashboard:overview',
      'dashboard:version',
    );

    return this.redisService.getOrSetWithLock(cacheKey, 120, () =>
      this.fetchOverviewFromDatabase(),
    );
  }

  private async fetchOverviewFromDatabase(): Promise<DashboardOverviewResponse> {
    const [
      orderAgg,
      pendingOrders,
      totalCustomers,
      totalProducts,
      invoiceAgg,
      monthlyRaw,
      recentOrders,
    ] = await Promise.all([
      this.orderRepository
        .createQueryBuilder('order')
        .select('COALESCE(SUM(order.totalAmount), 0)', 'totalSales')
        .addSelect('COUNT(order.id)', 'totalOrders')
        .getRawOne<{ totalSales: string; totalOrders: string }>(),

      this.orderRepository.count({
        where: { status: OrderStatus.PENDING },
      }),

      this.customerRepository.count({
        where: { isDeleted: false },
      }),

      this.productRepository.count(),

      this.invoiceRepository
        .createQueryBuilder('invoice')
        .select('COALESCE(SUM(invoice.totalAmount), 0)', 'revenueMTD')
        .where('invoice.status = :status', { status: InvoiceStatus.PAID })
        .getRawOne<{ revenueMTD: string }>(),

      this.orderRepository
        .createQueryBuilder('order')
        .select('EXTRACT(MONTH FROM order.orderDate)::int', 'month')
        .addSelect('COALESCE(SUM(order.totalAmount), 0)', 'totalSales')
        .addSelect('COUNT(order.id)::int', 'ordersCount')
        .groupBy('EXTRACT(MONTH FROM order.orderDate)')
        .getRawMany<{ month: number; totalSales: string; ordersCount: number }>(),

      this.orderRepository
        .createQueryBuilder('order')
        .leftJoinAndSelect('order.customer', 'customer')
        .orderBy('order.orderDate', 'DESC')
        .addOrderBy('order.id', 'DESC')
        .take(5)
        .getMany(),
    ]);

    return {
      totals: {
        totalSales: Number(orderAgg?.totalSales ?? 0),
        totalOrders: Number(orderAgg?.totalOrders ?? 0),
        pendingOrders,
        totalCustomers,
        totalProducts,
        revenueMTD: Number(invoiceAgg?.revenueMTD ?? 0),
      },
      monthly: monthlyRaw.map((row) => ({
        month: Number(row.month),
        totalSales: Number(row.totalSales ?? 0),
        ordersCount: Number(row.ordersCount ?? 0),
      })),
      recentActivities: recentOrders.map((ord) => ({
        id: ord.id,
        customerName:
          ord.customer?.companyName ||
          ord.customer?.contactName ||
          'Direct Customer',
        totalAmount: Number(ord.totalAmount ?? 0),
        status: ord.status,
        orderDate: ord.orderDate,
      })),
    };
  }
}
