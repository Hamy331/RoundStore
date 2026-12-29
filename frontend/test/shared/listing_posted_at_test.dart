import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restore/data/models/listing_model.dart';
import 'package:restore/features/listings/models/product_detail.dart';
import 'package:restore/features/listings/views/product_detail/widgets/product_detail_summary.dart';
import 'package:restore/l10n/app_localizations.dart';
import 'package:restore/shared/models/listing_card_item.dart';
import 'package:restore/shared/widgets/listing/app_listing_card.dart';
import 'package:restore/shared/widgets/listing/app_listing_row_card.dart';

void main() {
  testWidgets('thẻ tin và chi tiết cùng hiện thời gian đăng lại', (
    tester,
  ) async {
    final now = DateTime.now().toUtc();
    final created = now.subtract(const Duration(days: 27));
    final json = {
      'id': 'listing',
      'title': 'Camera',
      'createdAt': created.toIso8601String(),
      'publishedAt': now.subtract(const Duration(hours: 2)).toIso8601String(),
      'seller': {'id': 'seller'},
    };
    final item = ListingCardItem.fromJson(json);
    expect(item.listing.createdAt, created);
    await tester.pumpWidget(
      MaterialApp(
        locale: const Locale('vi'),
        supportedLocales: AppLocalizations.supportedLocales,
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        home: Scaffold(
          body: Row(
            children: [
              SizedBox(
                width: 200,
                child: AppListingCard(item: item, onFavoriteTap: () {}),
              ),
              Expanded(
                child: Column(
                  children: [
                    AppListingRowCard(
                      item: item,
                      onTap: () {},
                      onFavoriteTap: () {},
                    ),
                    ProductDetailSummary(detail: ProductDetail.fromJson(json)),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
    expect(find.text('2 giờ trước'), findsNWidgets(3));
    expect(find.text('27 ngày trước'), findsNothing);
  });

  test('dùng ngày tạo nếu tin thiếu ngày đăng', () {
    final created = DateTime.utc(2026, 12, 1);
    final listing = ListingModel.fromJson({
      'id': 'old',
      'createdAt': created.toIso8601String(),
    });
    expect(listing.postedAt, created);
    expect(ListingModel.fromJson({'id': 'undated'}).postedAt, isNull);
  });
}
