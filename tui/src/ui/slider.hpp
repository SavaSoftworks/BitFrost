// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

#pragma once
#include "render/grid.hpp"
#include "rpc/json.hpp"

namespace bf {
    const Json::Array *slider_options(const Json &setting);
    int selected_option(const Json &setting);
    int widest_option_label(const Json::Array &options);

    struct SliderTrack {
        int first, count, stride;
        bool leading = false, trailing = false;
        int width() const;
        int option_at(int column) const;
    };

    SliderTrack slider_track(int width, int count, int selected, int label_width);
    int slider_caption_width(int row_width, std::string_view label, int count, int label_width);
    void draw_slider(Grid &, int x, int y, int width, const Json &, SliderTrack, int selected, Color);
}
