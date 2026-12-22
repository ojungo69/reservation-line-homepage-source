/// sRGB colors paired with the surfaces on which they are used.
struct Palette: Sendable {
    let surface, canvas, ink, note, blue, onBlue, selection, onSelection: Int
    let amber, onAmber, green, onGreen, edge: Int

    static let light = Palette(surface: 0xFFFFFF, canvas: 0xF8FAFD, ink: 0x263348, note: 0x535F71,
                               blue: 0x0B57D0, onBlue: 0xFFFFFF, selection: 0xE8F0FE, onSelection: 0x0842A0,
                               amber: 0xFEF3D6, onAmber: 0x774600, green: 0xDDF5E4, onGreen: 0x0F5223, edge: 0x747775)
    static let dark = Palette(surface: 0x1E1F20, canvas: 0x131314, ink: 0xF0F3F8, note: 0xC4C7C5,
                              blue: 0xA8C7FA, onBlue: 0x062E6F, selection: 0x143E67, onSelection: 0xC2E7FF,
                              amber: 0x503816, onAmber: 0xFFE3A0, green: 0x153C2F, onGreen: 0xBCEACB, edge: 0x969D9F)
}
