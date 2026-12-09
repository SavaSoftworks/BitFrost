// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

#include "slider.hpp"
#include "format.hpp"
#include "list.hpp"
#include <algorithm>

namespace bf {
    const Json::Array *slider_options(const Json &setting) {
        const auto *type = std::get_if<std::string>(&setting["type"].value);
        if (!type || *type != "choice" || !setting["slider"].boolean()) {
            return nullptr;
        }
        const auto &options = setting["options"].array();
        return options.empty() ? nullptr : &options;
    }

    int selected_option(const Json &setting) {
        const auto &options = setting["options"].array();
        const auto &value = setting["value"];
        for (int index = int(options.size()) - 1; index >= 0; --index) {
            if (options[size_t(index)]["value"] == value) {
                return index;
            }
        }
        return -1;
    }

    int widest_option_label(const Json::Array &options) {
        int width = 0;
        for (const auto &option : options) {
            width = std::max(width, text_width(option["label"].str(shown(option["value"]))));
        }
        return width;
    }

    int SliderTrack::width() const {
        return count ? int(leading) + (count - 1) * stride + 1 + int(trailing) : 0;
    }

    int SliderTrack::option_at(int column) const {
        return column >= int(leading) && column < width() - int(trailing) ? first + (column - int(leading)) / stride
                                                                          : -1;
    }

    SliderTrack slider_track(int width, int count, int selected, int label_width) {
        if (width <= 0 || count <= 0) {
            return {0, 0, 1};
        }
        if (2 * count + label_width <= width) {
            return {0, count, 2};
        }
        if (count + 1 + label_width <= width) {
            return {0, count, 1};
        }
        int anchor = std::max(0, selected);
        int available = std::min(width, std::max(std::min(count, 3), width - 1 - label_width));
        int visible = std::min(count, std::max(1, available - 2));
        int first = std::clamp(anchor - visible / 2, 0, count - visible);
        if (available > visible && (first == 0 || first + visible == count)) {
            visible = std::min(count, available - 1);
            if (first > 0) {
                first = count - visible;
            }
        }
        bool leading = first > 0 && available > visible;
        bool trailing = first + visible < count && available > visible + int(leading);
        return {first, visible, 1, leading, trailing};
    }

    int slider_caption_width(int row_width, std::string_view label, int count, int label_width) {
        int value_width = std::min((row_width + 1) / 2, count + 1 + label_width);
        return std::min(text_width(label) + 1, std::max(0, row_width - value_width - 3));
    }

    void draw_slider(
        Grid &grid,
        int x,
        int y,
        int width,
        const Json &setting,
        SliderTrack track,
        int selected,
        Color foreground
    ) {
        int track_width = track.width();
        for (int column = 0; column < track_width; ++column) {
            int cell_x = x + column;
            if (grid.writable(cell_x, y)) {
                int option = track.option_at(column);
                const Cell &cell = grid.cells[size_t(y * grid.width + cell_x)];
                Color background = cell.glyph == "▀" ? cell.fg : cell.bg;
                const char *glyph = track.leading && column == 0                   ? "‹"
                                    : track.trailing && column == track_width - 1  ? "›"
                                    : (column - int(track.leading)) % track.stride ? "─"
                                    : option == selected                           ? "●"
                                                                                   : "○";
                grid.put(cell_x, y, glyph, foreground, background);
            }
        }
        int label_offset = track_width ? track_width + 1 : 0;
        if (track_width > 0 && track_width < width) {
            list_text(grid, x + track_width, y, " ", foreground, 1);
        }
        const auto &value = setting["value"];
        const auto &option_label = selected < 0 ? value : setting["options"].array()[size_t(selected)]["label"];
        if (const auto *label = std::get_if<std::string>(&option_label.value)) {
            list_text(grid, x + label_offset, y, *label, foreground, width - label_offset);
        } else {
            const auto &option_value = selected < 0 ? value : setting["options"].array()[size_t(selected)]["value"];
            list_text(grid, x + label_offset, y, shown(option_value), foreground, width - label_offset);
        }
    }
}
